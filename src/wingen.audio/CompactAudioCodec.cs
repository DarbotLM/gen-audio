using System.Security.Cryptography;

namespace WingenAudio;

internal static class CompactAudioCodec
{
    private const uint Magic = 0x31434157; // WAC1
    private const int HeaderBytes = 16;
    private const int DigestBytes = 32;
    private const int MaximumFrames = 16_000_000;
    private const int MinimumRate = 8000;
    private const int MaximumRate = 192000;
    private const double Mu = 255;
    private static readonly double LogMu = Math.Log(1 + Mu);

    private sealed record Wave(int Rate, int Bits, float[] Samples);
    internal sealed record EncodeResult(
        string Format, int QuantizationBits, string Law, int OriginalSampleRate, int OriginalBitsPerSample,
        int OriginalSampleCount, int SampleRate, int SampleCount, double DurationSeconds,
        long SourceBytes, int PayloadBytes, int EncodedBytes);

    internal static object Encode(string input, string output, int bits, int? rate, string law) =>
        Publish(output, stream => EncodeTo(input, stream, bits, rate, law));

    internal static EncodeResult EncodeTo(string input, Stream destination, int bits, int? rate, string law)
    {
        if (bits is < 2 or > 8)
            throw new ArgumentException("Quantization precision must be 2–8 bits per sample.");
        if (law is not ("linear" or "mulaw"))
            throw new ArgumentException("Quantization law must be linear or mulaw.");

        var source = ReadWave(input);
        int targetRate = rate ?? source.Rate;
        if (targetRate < MinimumRate || targetRate > source.Rate)
            throw new ArgumentException("Encode rate must be at least 8000 Hz and cannot exceed the source rate.");
        var samples = Resample(source.Samples, source.Rate, targetRate);
        int levels = 1 << (bits - 1);
        var payload = new byte[(samples.Length * bits + 7) / 8];
        int accumulator = 0;
        int available = 0;
        int offset = 0;
        foreach (float sample in samples)
        {
            double bounded = Math.Clamp(sample, -1, 1);
            double scaled = law == "linear" ? bounded :
                Math.CopySign(Math.Log(1 + Mu * Math.Abs(bounded)) / LogMu, bounded);
            int rounded = (int)Math.Round(scaled * levels, MidpointRounding.AwayFromZero);
            int code = Math.Clamp(rounded, -levels, levels - 1) + levels;
            accumulator |= code << available;
            available += bits;
            if (available >= 8)
            {
                payload[offset++] = (byte)accumulator;
                accumulator >>= 8;
                available -= 8;
            }
        }
        if (available != 0) payload[offset] = (byte)accumulator;
        using var packed = new MemoryStream(HeaderBytes + payload.Length);
        using var writer = new BinaryWriter(packed);
        writer.Write(Magic);
        writer.Write(targetRate);
        writer.Write(samples.Length);
        writer.Write((byte)bits);
        writer.Write((byte)(law == "mulaw" ? 1 : 0));
        writer.Write((ushort)0);
        writer.Write(payload);
        var bytes = packed.GetBuffer().AsSpan(0, (int)packed.Length);
        var digest = SHA256.HashData(bytes);
        destination.Write(bytes);
        destination.Write(digest);
        return new("WAC1", bits, law, source.Rate, source.Bits, source.Samples.Length, targetRate,
            samples.Length, samples.Length / (double)targetRate, new FileInfo(input).Length,
            payload.Length, HeaderBytes + payload.Length + DigestBytes);
    }

    internal static object Decode(string input, string output)
    {
        using var source = File.OpenRead(input);
        return Publish(output, stream => DecodeTo(source, stream));
    }

    internal static object DecodeTo(Stream source, Stream output)
    {
        using var reader = new BinaryReader(source, System.Text.Encoding.UTF8, leaveOpen: true);
        if (source.Length is < HeaderBytes + DigestBytes + 1 or > HeaderBytes + MaximumFrames + DigestBytes ||
            reader.ReadUInt32() != Magic)
            throw new InvalidDataException("Input is not a bounded WAC1 file.");
        int rate = reader.ReadInt32();
        int count = reader.ReadInt32();
        int bits = reader.ReadByte();
        int law = reader.ReadByte();
        if (reader.ReadUInt16() != 0 || rate is < MinimumRate or > MaximumRate ||
            count is < 1 or > MaximumFrames || bits is < 2 or > 8 || law > 1 ||
            source.Length != HeaderBytes + (count * bits + 7) / 8 + DigestBytes)
            throw new InvalidDataException("Invalid WAC1 header or payload length.");

        source.Position = 0;
        var packed = reader.ReadBytes((int)source.Length - DigestBytes);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(packed), reader.ReadBytes(DigestBytes)))
            throw new InvalidDataException("WAC1 checksum mismatch.");
        int levels = 1 << (bits - 1);
        int mask = (1 << bits) - 1;
        var table = new short[mask + 1];
        for (int code = 0; code <= mask; code++)
        {
            double normalized = (code - levels) / (double)levels;
            if (law == 1)
                normalized = Math.CopySign((Math.Exp(Math.Abs(normalized) * LogMu) - 1) / Mu, normalized);
            table[code] = (short)Math.Clamp(Math.Round(normalized * 32768), short.MinValue, short.MaxValue);
        }
        using var destination = new BinaryWriter(output, System.Text.Encoding.UTF8, leaveOpen: true);
        destination.Write("RIFF"u8);
        destination.Write(36 + count * 2);
        destination.Write("WAVEfmt "u8);
        destination.Write(16);
        destination.Write((ushort)1);
        destination.Write((ushort)1);
        destination.Write(rate);
        destination.Write(rate * 2);
        destination.Write((ushort)2);
        destination.Write((ushort)16);
        destination.Write("data"u8);
        destination.Write(count * 2);
        int accumulator = 0;
        int available = 0;
        int offset = HeaderBytes;
        for (int frame = 0; frame < count; frame++)
        {
            if (available < bits)
            {
                accumulator |= packed[offset++] << available;
                available += 8;
            }
            destination.Write(table[accumulator & mask]);
            accumulator >>= bits;
            available -= bits;
        }
        return new
        {
            format = "WAC1", quantizationBits = bits, law = law == 0 ? "linear" : "mulaw",
            sampleRate = rate, sampleCount = count, durationSeconds = count / (double)rate,
            decodedBytes = 44 + count * 2,
        };
    }

    internal static T Publish<T>(string path, Func<Stream, T> write)
    {
        string destination = Path.GetFullPath(path);
        string staging = Path.Combine(Path.GetDirectoryName(destination)!, $".wingen-{Guid.NewGuid():N}.tmp");
        try
        {
            T result;
            using (var output = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                result = write(output);
            File.Move(staging, destination);
            return result;
        }
        finally
        {
            if (File.Exists(staging)) File.Delete(staging);
        }
    }

    internal static object Measure(string input, string decoded)
    {
        var source = ReadWave(input);
        var result = ReadWave(decoded);
        if (source.Rate < result.Rate)
            throw new ArgumentException("Decoded rate cannot exceed the reference rate.");
        var referenceAtTarget = Resample(source.Samples, source.Rate, result.Rate);
        if (referenceAtTarget.Length != result.Samples.Length)
            throw new ArgumentException("Decoded clip length does not match the rate-converted reference.");
        var resultAtSource = Resample(result.Samples, result.Rate, source.Rate, source.Samples.Length);
        return new
        {
            sourceSampleRate = source.Rate, decodedSampleRate = result.Rate,
            targetRateAgainstLowPassedReference = Compare(referenceAtTarget, result.Samples),
            sourceRateAgainstOriginal = Compare(source.Samples, resultAtSource),
        };
    }

    private static object Compare(float[] reference, float[] actual)
    {
        double signal = 0, error = 0, peak = 0, dot = 0, outputPower = 0;
        for (int i = 0; i < reference.Length; i++)
        {
            double sample = reference[i];
            double output = actual[i];
            double difference = sample - output;
            signal += sample * sample;
            outputPower += output * output;
            error += difference * difference;
            dot += sample * output;
            peak = Math.Max(peak, Math.Abs(difference));
        }
        return new
        {
            sampleCount = reference.Length,
            snrDb = signal > 0 && error > 0 ? 10 * Math.Log10(signal / error) : (double?)null,
            rmsError = Math.Sqrt(error / reference.Length),
            peakError = peak,
            normalizedCorrelation = signal > 0 && outputPower > 0 ? dot / Math.Sqrt(signal * outputPower) : (double?)null,
        };
    }

    // A phase table avoids trigonometry in the per-sample loop. The narrower
    // transition for decimation scales with the source/target rate ratio.
    private static float[] Resample(float[] source, int sourceRate, int targetRate, int? expected = null)
    {
        if (sourceRate == targetRate) return source;
        double ratio = Math.Min(1.0, targetRate / (double)sourceRate);
        double cutoff = 0.45 * ratio;
        int radius = (int)Math.Ceiling(32 / ratio);
        int taps = 2 * radius + 1;
        const int phases = 512;
        var weights = new double[phases + 1][];
        for (int phase = 0; phase <= phases; phase++)
        {
            var coefficients = new double[taps];
            double sum = 0;
            for (int tap = 0; tap < taps; tap++)
            {
                double distance = (tap - radius - phase / (double)phases) / radius;
                double radians = 2 * Math.PI * cutoff * distance * radius;
                double window = Math.Abs(distance) > 1 ? 0 :
                    0.42 + 0.5 * Math.Cos(Math.PI * distance) + 0.08 * Math.Cos(2 * Math.PI * distance);
                double sinc = radians == 0 ? 1 : Math.Sin(radians) / radians;
                coefficients[tap] = sinc * window;
                sum += coefficients[tap];
            }
            for (int tap = 0; tap < taps; tap++) coefficients[tap] /= sum;
            weights[phase] = coefficients;
        }
        int size = expected ?? Math.Max(1, (int)Math.Round(source.Length * (targetRate / (double)sourceRate)));
        var samples = new float[size];
        for (int frame = 0; frame < size; frame++)
        {
            long numerator = (long)frame * sourceRate;
            int center = (int)(numerator / targetRate);
            int phase = (int)(((numerator % targetRate) * phases + targetRate / 2) / targetRate);
            var coefficients = weights[phase];
            int first = center - radius;
            int start = Math.Max(0, -first);
            int stop = Math.Min(taps, source.Length - first);
            double value = 0;
            for (int tap = start; tap < stop; tap++) value += source[first + tap] * coefficients[tap];
            samples[frame] = (float)value;
        }
        return samples;
    }

    private static Wave ReadWave(string path)
    {
        using var source = File.OpenRead(path);
        using var reader = new BinaryReader(source);
        if (source.Length < 44 || reader.ReadUInt32() != 0x46464952 ||
            reader.ReadUInt32() + 8L != source.Length || reader.ReadUInt32() != 0x45564157)
            throw new InvalidDataException("Expected a complete little-endian RIFF/WAVE file.");
        int rate = 0, format = 0, bits = 0;
        long pcmOffset = 0;
        uint pcmBytes = 0;
        while (source.Position + 8 <= source.Length)
        {
            uint chunk = reader.ReadUInt32();
            uint length = reader.ReadUInt32();
            long next = source.Position + length + (length & 1);
            if (next > source.Length)
                throw new InvalidDataException("Truncated WAV chunk.");
            if (chunk == 0x20746d66)
            {
                if (length < 16 || rate != 0)
                    throw new InvalidDataException("Invalid WAV format chunk.");
                format = reader.ReadUInt16();
                if (format is not (1 or 3) || reader.ReadUInt16() != 1)
                    throw new InvalidDataException("WAC1 encode expects mono PCM16 or IEEE Float32 WAV.");
                rate = reader.ReadInt32();
                int byteRate = reader.ReadInt32();
                int alignment = reader.ReadUInt16();
                bits = reader.ReadUInt16();
                if (rate is < MinimumRate or > MaximumRate || bits != (format == 1 ? 16 : 32) ||
                    byteRate != rate * (bits / 8) || alignment != bits / 8)
                    throw new InvalidDataException("Invalid WAV format or unsupported sample rate.");
            }
            else if (chunk == 0x61746164)
            {
                if (pcmOffset != 0 || length == 0 || length > MaximumFrames * 4)
                    throw new InvalidDataException("Invalid WAV PCM data length.");
                pcmOffset = source.Position;
                pcmBytes = length;
            }
            source.Position = next;
        }
        if (rate == 0 || pcmOffset == 0 || source.Position != source.Length)
            throw new InvalidDataException("WAV is missing complete PCM format or data chunks.");
        int width = bits / 8;
        if (pcmBytes % width != 0 || pcmBytes / width > MaximumFrames)
            throw new InvalidDataException("WAV has an invalid or excessive frame count.");
        int pcmCount = (int)(pcmBytes / width);
        source.Position = pcmOffset;
        var samples = new float[pcmCount];
        for (int i = 0; i < pcmCount; i++)
        {
            float sample = format == 1 ? reader.ReadInt16() / 32768f : reader.ReadSingle();
            if (!float.IsFinite(sample)) throw new InvalidDataException("WAV contains a non-finite sample.");
            samples[i] = sample;
        }
        return new Wave(rate, bits, samples);
    }
}
