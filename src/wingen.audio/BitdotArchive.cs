using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace WingenAudio;

internal static class BitdotArchive
{
    private const uint Magic = 0x31544442; // BDT1
    private const int HeaderSize = 16;
    private const int DigestSize = 32;
    private const int MaxAudioBytes = 16_000_048;
    private const int MaxMetadataBytes = 32768;
    private const int MaxPoints = 64000;
    private static readonly string[] LayerOrder =
        ["signal", "timbre", "tonality", "confidence", "quality", "pitch", "pace", "volume"];
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { MaxDepth = 24 };

    private sealed record Layer(string Id, double Minimum, double Maximum, string? Unit,
        string? Method, string? FrequencyEncoding);
    private sealed record Track(string SourceSha256, int SourceSampleRate, double DurationSeconds,
        int FrequencyBins, int TimeBins, double BinSeconds, double CoverageSeconds, int FftSize,
        int HopFrames, int FrequencyDownsample, int TimeDownsample, Layer[] Layers,
        [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
        JsonElement? ExecutionBitcube = null);
    private sealed record PreviewPoint(int Index, byte Value);

    internal static object Pack(string wav, string cube, string? output, int bits, int? rate, string law)
    {
        using var exactWav = File.OpenRead(wav);
        string sourceSha = Convert.ToHexStringLower(SHA256.HashData(exactWav));
        using var jsonSource = File.OpenRead(cube);
        if (jsonSource.Length is < 2 or > 8 * 1024 * 1024)
            throw new InvalidDataException("Cube metadata exceeds the supported size.");
        using var document = JsonDocument.Parse(jsonSource, new JsonDocumentOptions { MaxDepth = 24 });
        var root = document.RootElement;
        int cubeRevision = Int(root, "cube_revision");
        if (cubeRevision is < 4 or > 5 || Text(root, "source_sha256") != sourceSha)
            throw new InvalidDataException("Pack requires Cube v4 or v5 for the exact input WAV SHA-256.");

        var shape = Required(root, "cube_shape_f_t", JsonValueKind.Array);
        var downsample = Required(root, "downsample_sf_st", JsonValueKind.Array);
        if (shape.GetArrayLength() != 2 || downsample.GetArrayLength() != 2)
            throw new InvalidDataException("Cube shape and downsample must each have two entries.");
        var layerStats = Required(root, "layers", JsonValueKind.Object);
        if (layerStats.EnumerateObject().Count() != LayerOrder.Length)
            throw new InvalidDataException("Cube descriptor set must contain exactly eight layers.");
        var layers = LayerOrder.Select(id =>
        {
            var spec = Required(layerStats, id, JsonValueKind.Object);
            return new Layer(id, 0, 1, OptionalText(spec, "unit"), OptionalText(spec, "method"),
                OptionalText(spec, "frequency_encoding"));
        }).ToArray();
        var track = new Track(sourceSha, Int(root, "sample_rate"), Number(root, "duration_s"),
            Int(shape[0]), Int(shape[1]), Number(root, "bin_seconds"), Number(root, "cube_covers_s"),
            Int(root, "n_fft"), Int(root, "hop"), Int(downsample[0]), Int(downsample[1]), layers,
            root.TryGetProperty("executionBitcube", out var execution) ? execution : null);
        ValidateTrack(track);

        var preview = Required(root, "points_preview", JsonValueKind.Array);
        int pointCount = preview.GetArrayLength();
        if (pointCount != Int(root, "n_points") || pointCount > MaxPoints)
            throw new InvalidDataException("Cube preview count is inconsistent or exceeds the limit.");
        var points = new List<PreviewPoint>(pointCount);
        double maxError = 0, sumSquareError = 0;
        foreach (var item in preview.EnumerateArray())
        {
            int layer = Array.IndexOf(LayerOrder, Text(item, "layer"));
            double height = Number(item, "z");
            if (layer < 0 || Math.Abs(height - layer / 7d) > 0.000006)
                throw new InvalidDataException("Cube preview has a point outside the declared layer order.");
            int freq = Bin(Number(item, "f"), track.FrequencyBins);
            int time = Bin(Number(item, "t"), track.TimeBins);
            double value = Number(item, "v");
            if (value is < 0 or > 1) throw new InvalidDataException("Descriptor value is outside [0, 1].");
            byte quantized = (byte)Math.Round(value * 255, MidpointRounding.AwayFromZero);
            double error = Math.Abs(value - quantized / 255d);
            maxError = Math.Max(maxError, error);
            sumSquareError += error * error;
            points.Add(new PreviewPoint((layer * track.FrequencyBins + freq) * track.TimeBins + time, quantized));
        }
        points.Sort((a, b) => a.Index.CompareTo(b.Index));
        for (int i = 1; i < points.Count; i++)
            if (points[i].Index == points[i - 1].Index)
                throw new InvalidDataException("Cube preview repeats a layer/frequency/time cell.");

        using var audio = new MemoryStream();
        var audioInfo = CompactAudioCodec.EncodeTo(wav, audio, bits, rate, law);
        if (audioInfo.OriginalSampleRate != track.SourceSampleRate ||
            Math.Abs(track.DurationSeconds - audioInfo.OriginalSampleCount / (double)audioInfo.OriginalSampleRate) >
                0.5 / audioInfo.OriginalSampleRate)
            throw new InvalidDataException("Cube clock does not match the source WAV.");

        var metadata = JsonSerializer.SerializeToUtf8Bytes(track, Json);
        if (metadata.Length > MaxMetadataBytes)
            throw new InvalidDataException("Descriptor metadata exceeds the package limit.");
        using var package = new MemoryStream();
        using var writer = new BinaryWriter(package, Encoding.UTF8, leaveOpen: true);
        writer.Write(Magic);
        writer.Write((int)audio.Length);
        writer.Write(metadata.Length);
        writer.Write(points.Count);
        audio.Position = 0;
        audio.CopyTo(package);
        writer.Write(metadata);
        foreach (var point in points)
        {
            writer.Write(point.Index);
            writer.Write(point.Value);
        }
        var bytes = package.GetBuffer().AsSpan(0, (int)package.Length);
        writer.Write(SHA256.HashData(bytes));
        if (output is null)
        {
            audio.Position = 0;
            var decoded = CompactAudioCodec.DecodeTo(audio, Stream.Null);
            return new { sourceSha256 = sourceSha, cubeRevision, track.FrequencyBins, track.TimeBins,
                track.CoverageSeconds, presentPoints = points.Count, packageBytes = package.Length, decoded };
        }
        return CompactAudioCodec.Publish(output, destination =>
        {
            package.Position = 0;
            package.CopyTo(destination);
            return new
            {
                format = "BDT1", sourceSha256 = sourceSha, packageBytes = package.Length,
                audioBytes = audio.Length, descriptorBytes = metadata.Length + points.Count * 5,
                descriptorMetadataBytes = metadata.Length, containerOverheadBytes = HeaderSize + DigestSize,
                inputCubeBytes = jsonSource.Length, presentPoints = points.Count, audio = audioInfo,
                descriptorQuantizationBits = 8, maximumValueError = maxError,
                rmsValueError = points.Count == 0 ? 0 : Math.Sqrt(sumSquareError / points.Count),
            };
        });
    }

    internal static object Unpack(string input, string wav, string? descriptors, string? audioOut)
    {
        string[] destinations = new[] { wav, descriptors, audioOut }.OfType<string>().Select(Path.GetFullPath).ToArray();
        if (destinations.Distinct(StringComparer.OrdinalIgnoreCase).Count() != destinations.Length ||
            destinations.Any(path => File.Exists(path) || Directory.Exists(path)))
            throw new IOException("Choose distinct output paths that do not already exist.");
        using var source = File.OpenRead(input);
        if (source.Length < HeaderSize + DigestSize || source.Length >
            HeaderSize + MaxAudioBytes + MaxMetadataBytes + MaxPoints * 5 + DigestSize)
            throw new InvalidDataException("Invalid BDT1 package size.");
        using var reader = new BinaryReader(source);
        if (reader.ReadUInt32() != Magic) throw new InvalidDataException("Expected a BDT1 package.");
        int audioSize = reader.ReadInt32();
        int metadataSize = reader.ReadInt32();
        int pointCount = reader.ReadInt32();
        if (audioSize is < 49 or > MaxAudioBytes || metadataSize is < 2 or > MaxMetadataBytes ||
            pointCount is < 0 or > MaxPoints ||
            source.Length != HeaderSize + audioSize + metadataSize + pointCount * 5 + DigestSize)
            throw new InvalidDataException("Invalid BDT1 section sizes.");
        source.Position = 0;
        var contents = reader.ReadBytes((int)source.Length - DigestSize);
        if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(contents), reader.ReadBytes(DigestSize)))
            throw new InvalidDataException("BDT1 checksum mismatch.");
        var track = JsonSerializer.Deserialize<Track>(contents.AsSpan(HeaderSize + audioSize, metadataSize), Json)
            ?? throw new InvalidDataException("Missing descriptor metadata.");
        ValidateTrack(track);

        var points = new List<object>(pointCount);
        int previous = -1;
        int cells = track.FrequencyBins * track.TimeBins;
        int pointOffset = HeaderSize + audioSize + metadataSize;
        for (int i = 0; i < pointCount; i++)
        {
            int index = BinaryPrimitives.ReadInt32LittleEndian(contents.AsSpan(pointOffset + i * 5, 4));
            if (index <= previous || index >= LayerOrder.Length * cells)
                throw new InvalidDataException("BDT1 descriptor cells must be ordered and unique.");
            if (descriptors is not null)
            {
                byte amplitude = contents[pointOffset + i * 5 + 4];
                int layer = index / cells;
                int freq = index % cells / track.TimeBins;
                int time = index % track.TimeBins;
                points.Add(new { layer = LayerOrder[layer], frequencyBin = freq, timeBin = time,
                    amplitudeU8 = amplitude, value = amplitude / 255d });
            }
            previous = index;
        }
        var payload = contents.AsSpan(HeaderSize, audioSize).ToArray();
        using var audio = new MemoryStream(payload, writable: false);
        using var rebuilt = new MemoryStream();
        object decoded = CompactAudioCodec.DecodeTo(audio, rebuilt);
        int decodedRate = BinaryPrimitives.ReadInt32LittleEndian(payload.AsSpan(4, 4));
        int decodedCount = BinaryPrimitives.ReadInt32LittleEndian(payload.AsSpan(8, 4));
        if (decodedRate > track.SourceSampleRate ||
            Math.Abs(decodedCount / (double)decodedRate - track.DurationSeconds) > 1.0 / decodedRate)
            throw new InvalidDataException("BDT1 audio and descriptor clocks disagree.");
        string wavSha = Convert.ToHexStringLower(SHA256.HashData(rebuilt.GetBuffer().AsSpan(0, (int)rebuilt.Length)));
        CompactAudioCodec.Publish(wav, destination =>
        {
            rebuilt.Position = 0;
            rebuilt.CopyTo(destination);
            return true;
        });
        if (descriptors is not null)
            CompactAudioCodec.Publish(descriptors, destination =>
            {
                JsonSerializer.Serialize(destination, new
                {
                    schema = "wingen.bitdot.preview.v1", archiveSourceSha256 = track.SourceSha256,
                    decodedWavSha256 = wavSha, descriptorQuantizationBits = 8,
                    missingCellMeaning = "not present in source Cube preview", track, points,
                }, Json);
                return true;
            });
        if (audioOut is not null)
            CompactAudioCodec.Publish(audioOut, destination => { destination.Write(payload); return true; });
        return new
        {
            format = "BDT1", packageBytes = source.Length, audioBytes = audioSize,
            descriptorBytes = metadataSize + pointCount * 5, presentPoints = pointCount,
            sourceSha256 = track.SourceSha256, decodedWavSha256 = wavSha, audio = decoded,
        };
    }

    private static void ValidateTrack(Track t)
    {
        if (t.ExecutionBitcube is { } cube)
            Contracts.ExecutionCube.Validate(t.SourceSha256, (long)Math.Round(t.SourceSampleRate * t.DurationSeconds),
                cube.Deserialize<System.Text.Json.Nodes.JsonObject>() ?? throw new InvalidDataException("Invalid execution Bitcube."));
        double binSpan = t.BinSeconds * t.TimeBins;
        bool knownCoverage = Math.Abs(t.CoverageSeconds - binSpan) <= 0.00001 ||
            Math.Abs(t.CoverageSeconds - Math.Min(t.DurationSeconds, binSpan)) <= 0.00001;
        if (t.SourceSha256 is not { Length: 64 } || t.SourceSha256.Any(c => !(c is >= '0' and <= '9' or >= 'a' and <= 'f')) ||
            t.SourceSampleRate is < 8000 or > 192000 || t.FrequencyBins is < 1 or > 1024 || t.TimeBins is < 1 or > 4096 ||
            !double.IsFinite(t.DurationSeconds) || t.DurationSeconds <= 0 || t.DurationSeconds > 2000 ||
            t.FftSize is < 2 or > 32768 || t.HopFrames is < 1 or > 32768 ||
            t.FrequencyDownsample is < 1 or > 32768 || t.TimeDownsample is < 1 or > 32768 ||
            // The last decimated block may contain only the remaining FFT bins.
            (t.FrequencyBins - 1) * t.FrequencyDownsample >= t.FftSize / 2 + 1 ||
            !double.IsFinite(t.BinSeconds) || t.BinSeconds <= 0 ||
            Math.Abs(t.BinSeconds - (double)t.HopFrames * t.TimeDownsample / t.SourceSampleRate) > 0.000001 ||
            !double.IsFinite(t.CoverageSeconds) || t.CoverageSeconds <= 0 ||
            !knownCoverage ||
            t.CoverageSeconds - t.DurationSeconds > t.BinSeconds ||
            t.Layers is null || t.Layers.Length != LayerOrder.Length)
            throw new InvalidDataException("Invalid BDT1 descriptor metadata.");
        for (int i = 0; i < LayerOrder.Length; i++)
        {
            var layer = t.Layers[i];
            if (layer is null || layer.Id != LayerOrder[i] || layer.Minimum != 0 || layer.Maximum != 1 ||
                layer.Unit is { Length: > 128 } || layer.Method is { Length: > 128 } ||
                layer.FrequencyEncoding is { Length: > 128 })
                throw new InvalidDataException("Invalid BDT1 descriptor order or range.");
        }
    }

    private static int Bin(double value, int bins)
    {
        int index = value is >= 0 and <= 1 ? (int)Math.Round(value * (bins - 1)) : -1;
        if (index < 0 || Math.Abs(value - index / (double)Math.Max(bins - 1, 1)) > 0.000006)
            throw new InvalidDataException("Cube preview coordinate does not match an encoded bin.");
        return index;
    }

    private static JsonElement Required(JsonElement obj, string name, JsonValueKind kind)
    {
        if (obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var value) && value.ValueKind == kind)
            return value;
        throw new InvalidDataException($"Cube property '{name}' is missing or invalid.");
    }
    private static string Text(JsonElement obj, string name) => Required(obj, name, JsonValueKind.String).GetString()!;
    private static string? OptionalText(JsonElement obj, string name) => obj.TryGetProperty(name, out _) ? Text(obj, name) : null;
    private static int Int(JsonElement obj, string name) => Int(Required(obj, name, JsonValueKind.Number));
    private static int Int(JsonElement value) => value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out int number)
        ? number : throw new InvalidDataException("Expected an integral cube field.");
    private static double Number(JsonElement obj, string name) =>
        Required(obj, name, JsonValueKind.Number).TryGetDouble(out double number) && double.IsFinite(number) ? number :
            throw new InvalidDataException($"Cube property '{name}' must be finite.");
}
