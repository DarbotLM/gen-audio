using System.Diagnostics;
using System.Security.Cryptography;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Mxc.Sdk;
using Microsoft.Mxc.Sdk.V1;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using PowerTorch;
using PowerTorch.Cpu;
using PowerTorch.DirectML;
using WingenAudio.VibeVoice;
using WingenAudio.Contracts;
using WingenAudio;

return await WingenAudioHost.RunAsync(args);

internal static class WingenAudioHost
{
    private const int MaxRequestBytes = 64 * 1024;
    private const int MaxResponseBytes = 4 * 1024 * 1024;
    private const string RequestLimitMessage = "JSON request exceeds 64 KiB.";
    private const string ResponseLimitMessage = "Worker response exceeds 4 MiB.";

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
    };

    public static async Task<int> RunAsync(string[] args)
    {
        try
        {
            if (args.Length == 0 || args is ["help"] or ["--help"] or ["-h"])
            {
                PrintHelp();
                return 0;
            }

            return args[0] switch
            {
                "version" => WriteVersion(),
                "output-dir" when args.Length == 1 => WriteOutputDirectory(),
                "cube-layers" => RunCubeLayers(args[1..]),
                "codec" => RunCodec(args[1..]),
                "bitdot" => RunBitdot(args[1..]),
                "bitcube" => RunBitcube(args[1..]),
                "mxc" => await RunMxcAsync(args[1..]),
                "powertorch" => RunPowerTorch(args[1..]),
                "speech" => RunSpeech(args[1..]),
                "vibevoice" => await RunVibeVoiceAsync(args[1..]),
                "worker" => await RunWorkerAsync(args[1..]),
                "worker-server" => await RunWorkerServerAsync(args[1..]),
                "score" => RunScore(args[1..]),
                _ => throw new ArgumentException($"Unknown wingen.audio command '{args[0]}'."),
            };
        }
        catch (Exception error) when (error is ArgumentException or JsonException or IOException or InvalidDataException or HttpRequestException or MxcException
            or Microsoft.ML.OnnxRuntime.OnnxRuntimeException or FormatException or OverflowException or DllNotFoundException or EntryPointNotFoundException
            or OperationCanceledException or InvalidOperationException or UnauthorizedAccessException or KeyNotFoundException
            or System.Runtime.InteropServices.COMException)
        {
            Console.Error.WriteLine(JsonSerializer.Serialize(new
            {
                ok = false,
                error = error.GetType().Name,
                message = error.Message,
            }, JsonOptions));
            return 1;
        }
    }

    private static int WriteOutputDirectory()
    {
        Console.WriteLine(OutputDirectory.Resolve());
        return 0;
    }

    private static string Artifact(Dictionary<string, string> options, string suffix, string key = "output") =>
        options.TryGetValue(key, out var path) ? path :
            OutputDirectory.For(Path.GetFileNameWithoutExtension(Require(options, "input")) + suffix);

    private static int WriteVersion()
    {
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            product = "wingen.audio",
            fonnx = Fonnx.Native.Runtime.Profiles,
            version = typeof(WingenAudioHost).Assembly.GetName().Version?.ToString(),
            runtime = Environment.Version.ToString(),
            platform = Environment.OSVersion.VersionString,
            mxc = MxcPlatform.NativeVersion,
        }, JsonOptions));
        return 0;
    }

    private static int RunCubeLayers(string[] args)
    {
        var options = ParseOptions(args);
        var result = CubeLayers.Generate(
            Require(options, "input"),
            Artifact(options, ".cube.json"),
            options.GetValueOrDefault("png") ?? string.Empty,
            Require(options, "stem"),
            Require(options, "engine"),
            options.GetValueOrDefault("label") ?? string.Empty,
            options.GetValueOrDefault("repo-root") ?? Directory.GetCurrentDirectory());
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            output = result.OutputPath,
            png = result.PngPath?.Value,
            result.SourceSha256,
            pointCount = result.PointCount,
            cubeShape = new[] { result.CubeShape.Item1, result.CubeShape.Item2 },
            durationSeconds = result.DurationSeconds,
            invHdr = result.InvHdr,
        }, JsonOptions));
        return 0;
    }

    private static int RunCodec(string[] args)
    {
        if (args.Length == 0)
            throw new ArgumentException("Expected codec encode, decode, or measure.");
        var options = ParseOptions(args[1..]);
        string[] allowed = args[0] switch
        {
            "encode" => ["input", "output", "bits", "sample-rate", "law"],
            "decode" => ["input", "output"],
            "measure" => ["input", "decoded"],
            _ => throw new ArgumentException($"Unknown codec operation '{args[0]}'."),
        };
        foreach (string key in options.Keys)
            if (!allowed.Contains(key, StringComparer.OrdinalIgnoreCase))
                throw new ArgumentException($"Unexpected codec option --{key}.");

        var timer = Stopwatch.StartNew();
        string input = Require(options, "input");
        object result = args[0] switch
        {
            "encode" => CompactAudioCodec.Encode(input, Artifact(options, ".wac"), CodecInt(options, "bits") ?? 8,
                CodecInt(options, "sample-rate"), options.GetValueOrDefault("law", "mulaw")),
            "decode" => CompactAudioCodec.Decode(input, Artifact(options, ".decoded.wav")),
            _ => CompactAudioCodec.Measure(input, Require(options, "decoded")),
        };
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true, operation = args[0], elapsedMs = timer.Elapsed.TotalMilliseconds, result,
        }, JsonOptions));
        return 0;
    }

    private static int? CodecInt(Dictionary<string, string> options, string name) =>
        !options.TryGetValue(name, out var value) ? null :
        int.TryParse(value, out int parsed) ? parsed : throw new ArgumentException($"Expected an integer for --{name}.");

    private static int RunBitdot(string[] args)
    {
        if (args.Length == 0) throw new ArgumentException("Expected bitdot verify, pack or unpack.");
        var options = ParseOptions(args[1..]);
        string[] allowed = args[0] switch
        {
            "pack" => ["input", "cube", "output", "bits", "sample-rate", "law"],
            "verify" => ["input", "cube", "bits", "sample-rate", "law"],
            "unpack" => ["input", "output", "descriptors", "audio-payload"],
            _ => throw new ArgumentException($"Unknown bitdot operation '{args[0]}'."),
        };
        foreach (string key in options.Keys)
            if (!allowed.Contains(key, StringComparer.OrdinalIgnoreCase))
                throw new ArgumentException($"Unexpected bitdot option --{key}.");
        var timer = Stopwatch.StartNew();
        string input = Require(options, "input");
        object result = args[0] == "unpack"
            ? BitdotArchive.Unpack(input, Artifact(options, ".decoded.wav"), options.GetValueOrDefault("descriptors"),
                options.GetValueOrDefault("audio-payload"))
            : BitdotArchive.Pack(input, Require(options, "cube"),
                args[0] == "verify" ? null : Artifact(options, ".bdt"), CodecInt(options, "bits") ?? 8,
                CodecInt(options, "sample-rate"), options.GetValueOrDefault("law", "mulaw"));
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true, operation = args[0], elapsedMs = timer.Elapsed.TotalMilliseconds, result,
        }, JsonOptions));
        return 0;
    }

    private static int RunBitcube(string[] args)
    {
        var options = ParseOptions(args);
        if (options.TryGetValue("receipt", out var manifest))
        {
            if (options.Keys.Any(key => key is not ("input" or "output" or "receipt")))
                throw new ArgumentException("Receipt analysis accepts only input, output and receipt.");
            var receipt = JsonNode.Parse(File.ReadAllText(manifest))?.AsObject()
                ?? throw new InvalidDataException("Expected a generation receipt.");
            var plane = WorkerExecution(receipt);
            var output = ExecutionCube.Publish(Require(options, "input"), receipt["engine"]?.ToString() ??
                throw new InvalidDataException("Receipt is missing its engine."), plane, Require(options, "output"));
            Console.WriteLine(JsonSerializer.Serialize(new { ok = true, output, executionBitcube = plane }, JsonOptions));
            return 0;
        }
        if (options.Keys.Any(key => key is not ("input" or "output" or "png" or "spectrogram" or "stem" or "repo-root")))
        {
            throw new ArgumentException("Unknown bitcube option.");
        }
        var result = CubeLayers.Analyze(
            Require(options, "input"), Artifact(options, ".cube.json"), Artifact(options, "-cube.png", "png"),
            Artifact(options, "-spectrogram.png", "spectrogram"), Require(options, "stem"),
            options.GetValueOrDefault("repo-root") ?? Directory.GetCurrentDirectory());
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            output = result.OutputPath,
            png = result.PngPath?.Value,
            spectrogram = result.SpectrogramPath?.Value,
            result.SourceSha256,
            pointCount = result.PointCount,
            durationSeconds = result.DurationSeconds,
            invHdr = result.InvHdr,
            synthesizedSpeech = false,
        }, JsonOptions));
        return 0;
    }

    private static JsonObject WorkerExecution(JsonObject receipt, JsonNode? request = null)
    {
        if (receipt["ok"]?.GetValue<bool>() == false || receipt["synthesizedSpeech"]?.GetValue<bool>() == false)
            throw new InvalidDataException("A successful generation receipt is required.");
        string sha = receipt["sha256"]?.ToString() ?? receipt["cube"]?["source_sha256"]?.ToString()
            ?? throw new InvalidDataException("Generation receipt has no source hash.");
        if (receipt["executionBitcube"] is JsonObject existing)
        {
            long samples = receipt["samples"]?.GetValue<long>()
                ?? throw new InvalidDataException("Execution receipt has no sample count.");
            ExecutionCube.Validate(sha, samples, existing);
            return existing;
        }
        var provenance = receipt["provenance"];
        var execution = provenance?["execution"] ?? receipt["execution"];
        var backend = execution?["backend"]?.ToString();
        var requested = execution?["requested"]?["backend"] ?? request?["execution"]?["backend"];
        var actual = backend is null ? null : new JsonArray(backend);
        return ExecutionCube.Create(sha, new JsonObject
        {
            ["requestedProvider"] = requested?.DeepClone(),
            ["actualExecutionProviders"] = actual,
            ["modelPrecision"] = execution?["precision"]?.DeepClone(),
            ["gpuAdapter"] = execution?["hardware"]?["name"]?.DeepClone(),
            ["peakRamBytes"] = provenance?["peak_working_set_bytes"]?.DeepClone(),
            ["modelLoadMs"] = provenance?["model_load_seconds"]?.GetValue<double>() * 1000,
            ["timeToFirstAudioMs"] = provenance?["time_to_first_audio_seconds"]?.GetValue<double>() * 1000,
            ["realTimeFactor"] = provenance?["timing"]?["real_time_factor"]?.DeepClone(),
            ["generatedSampleCount"] = receipt["samples"]?.DeepClone()
        });
    }

    private static void RecordWorkerExecution(JsonObject receipt, JsonNode? request, string? localWave)
    {
        JsonObject evidence = receipt;
        if (localWave is not null && receipt["executionBitcube"] is null)
        {
            var manifest = new FileInfo(Path.ChangeExtension(localWave, ".synth.json"));
            if (manifest.Exists && manifest.Length <= MaxResponseBytes)
            {
                var record = JsonNode.Parse(File.ReadAllBytes(manifest.FullName))?.AsObject();
                if (record is not null && record["sha256"]?.ToString() == receipt["sha256"]?.ToString() &&
                    record["engine"]?.ToString() == receipt["engine"]?.ToString())
                    evidence = record;
            }
        }
        var plane = WorkerExecution(evidence, request);
        receipt["executionBitcube"] ??= plane.DeepClone();
        if (localWave is null) return;
        var target = Path.ChangeExtension(localWave, ".execution.bitcube.json");
        using var wave = File.OpenRead(localWave);
        string hash = Convert.ToHexStringLower(SHA256.HashData(wave));
        if (hash != plane["sourceSha256"]?.ToString()) throw new InvalidDataException("Worker WAV digest mismatch.");
        if (File.Exists(target))
        {
            using var previous = File.OpenRead(target);
            if (previous.Length > 8 * 1024 * 1024 ||
                !JsonNode.DeepEquals(JsonNode.Parse(previous)?["executionBitcube"], plane))
                throw new InvalidDataException("Existing worker Bitcube does not match this receipt.");
        }
        else
        {
            ExecutionCube.Publish(localWave, receipt["engine"]?.ToString() ??
                throw new InvalidDataException("Missing worker engine."), plane, target);
        }
        receipt["bitcubePath"] = target;
    }

    private static async Task<int> RunWorkerServerAsync(string[] args)
    {
        var options = ParseOptions(args);
        var engine = WorkerDomain.ParseEngine(Require(options, "engine"));
        var listen = new Uri(Require(options, "listen"));
        var upstream = new Uri(Require(options, "upstream").TrimEnd('/') + "/");
        if (!IsLoopback(listen) || !IsLoopback(upstream))
        {
            throw new ArgumentException("worker-server listen and upstream URIs must be loopback-only.");
        }

        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.Logging.AddSimpleConsole(logging =>
        {
            logging.SingleLine = true;
            logging.TimestampFormat = "O ";
        });
        builder.WebHost.UseUrls(listen.GetLeftPart(UriPartial.Authority));
        builder.Services.AddHttpClient("wingen-worker", client =>
        {
            client.BaseAddress = upstream;
            client.Timeout = TimeSpan.FromSeconds(GetInt(options, "timeout", 1800));
        });
        await using var app = builder.Build();
        app.Use(async (context, next) =>
        {
            context.Response.Headers["X-Wingen-Audio-Control"] = "native";
            await next();
        });

        app.MapMethods("/{**workerPath}", new[] { "GET", "POST" }, async (
            HttpContext context,
            IHttpClientFactory factory,
            CancellationToken cancellationToken) =>
        {
            var path = context.Request.Path.Value ?? "/";
            if (!path.Equals("/", StringComparison.Ordinal)
                && !path.Equals("/status", StringComparison.Ordinal)
                && !path.Equals("/load", StringComparison.Ordinal)
                && !path.Equals("/unload", StringComparison.Ordinal)
                && !path.Equals("/generate", StringComparison.Ordinal)
                && !path.StartsWith("/v1/", StringComparison.Ordinal))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                await context.Response.WriteAsJsonAsync(new
                {
                    ok = false,
                    synthesizedSpeech = false,
                    errors = new[] { new { code = "not_found", message = "Unknown worker route." } },
                }, cancellationToken);
                return;
            }

            if (context.Request.ContentLength > MaxRequestBytes ||
                await ReadBoundedBodyAsync(context.Request.Body, MaxRequestBytes, cancellationToken) is not { } requestBody)
            {
                await WriteLimitErrorAsync(context, StatusCodes.Status413PayloadTooLarge, RequestLimitMessage, cancellationToken);
                return;
            }

            using var upstreamRequest = new HttpRequestMessage(
                new HttpMethod(context.Request.Method),
                path + context.Request.QueryString);
            if (requestBody.Length > 0)
            {
                upstreamRequest.Content = new ByteArrayContent(requestBody);
                if (context.Request.ContentType is not null)
                {
                    upstreamRequest.Content.Headers.ContentType = MediaTypeHeaderValue.Parse(context.Request.ContentType);
                }
            }
            using var client = factory.CreateClient("wingen-worker");
            using var upstreamResponse = await client.SendAsync(upstreamRequest, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            var responseBody = await ReadWorkerResponseAsync(upstreamResponse, cancellationToken);
            if (responseBody is not null && upstreamResponse.IsSuccessStatusCode)
            {
                var reply = JsonNode.Parse(responseBody) as JsonObject;
                if (reply?["ok"]?.GetValue<bool>() != false && reply?["engine"]?.ToString() != WorkerDomain.EngineId(engine))
                {
                    context.Response.StatusCode = StatusCodes.Status502BadGateway;
                    await context.Response.WriteAsJsonAsync(new {
                        ok = false, synthesizedSpeech = false,
                        errors = new[] { new { code = "worker_identity_mismatch", message = "Unexpected upstream engine." } }
                    }, cancellationToken);
                    return;
                }
            }
            if (responseBody is not null && upstreamResponse.IsSuccessStatusCode && path is ("/generate" or "/v1/generate"))
            {
                var node = JsonNode.Parse(responseBody)?.AsObject() ?? throw new JsonException("Invalid generation receipt.");
                if (node["synthesizedSpeech"]?.GetValue<bool>() == true)
                {
                    var wave = node["output"]?.GetValue<string>();
                    RecordWorkerExecution(node, JsonNode.Parse(requestBody), File.Exists(wave) ? Path.GetFullPath(wave!) : null);
                    responseBody = JsonSerializer.SerializeToUtf8Bytes(node, JsonOptions);
                }
            }
            if (responseBody is not null && path is ("/" or "/status" or "/v1/status"))
            {
                var node = JsonNode.Parse(responseBody) as JsonObject
                    ?? throw new JsonException("Worker status returned non-object JSON.");
                node["controlMode"] = "wingen.audio/mxc";
                node["controlPid"] = Environment.ProcessId;
                node["controlEngine"] = WorkerDomain.EngineId(engine);
                responseBody = JsonSerializer.SerializeToUtf8Bytes(node, JsonOptions);
            }
            // Status decoration can grow a valid upstream body beyond the wire limit.
            if (responseBody is null || responseBody.Length > MaxResponseBytes)
            {
                await WriteLimitErrorAsync(context, StatusCodes.Status502BadGateway, ResponseLimitMessage, cancellationToken);
                return;
            }

            context.Response.StatusCode = (int)upstreamResponse.StatusCode;
            context.Response.ContentType = "application/json; charset=utf-8";
            await context.Response.Body.WriteAsync(responseBody, cancellationToken);
        });

        app.Lifetime.ApplicationStarted.Register(() =>
            Console.Error.WriteLine($"wingen.audio worker-server engine={WorkerDomain.EngineId(engine)} listen={listen} upstream={upstream} pid={Environment.ProcessId}"));
        await app.RunAsync();
        return 0;
    }

    private static Task WriteLimitErrorAsync(HttpContext context, int status, string message, CancellationToken cancellationToken)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(new
        {
            ok = false,
            errors = new[] { new { code = "resource_limit", message } },
        }, cancellationToken);
    }

    private static async Task<byte[]?> ReadWorkerResponseAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        if (response.Content.Headers.ContentLength > MaxResponseBytes)
        {
            return null;
        }
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        return await ReadBoundedBodyAsync(stream, MaxResponseBytes, cancellationToken);
    }

    private static async Task<byte[]?> ReadBoundedBodyAsync(Stream source, int limit, CancellationToken cancellationToken)
    {
        using var buffer = new MemoryStream();
        var chunk = new byte[8192];
        while (true)
        {
            var remaining = limit - (int)buffer.Length;
            // At the limit, probe one byte to distinguish exact-size EOF from overflow.
            var count = await source.ReadAsync(chunk.AsMemory(0, Math.Min(chunk.Length, remaining + 1)), cancellationToken);
            if (count == 0) return buffer.ToArray();
            if (count > remaining) return null;
            buffer.Write(chunk, 0, count);
        }
    }

    private static async Task<int> RunWorkerAsync(string[] args)
    {
        var options = ParseOptions(args);
        var action = WorkerActionDomain.ParseAction(Require(options, "action"));
        var engine = WorkerDomain.ParseEngine(Require(options, "engine"));
        var url = options.GetValueOrDefault("url")
            ?? DefaultWorkerUrl(engine);
        var timeoutSeconds = GetInt(options, "timeout", 1200);
        var route = WorkerActionDomain.MethodAndPath(action);
        var method = route.Item1;
        var path = route.Item2;
        JsonObject? request = null;
        if (action == WorkerAction.Generate)
        {
            request = await ReadObjectAsync(Require(options, "request"));
        }

        using var client = new HttpClient
        {
            Timeout = TimeSpan.FromSeconds(timeoutSeconds),
            BaseAddress = new Uri(url.TrimEnd('/') + "/"),
        };
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var message = new HttpRequestMessage(new HttpMethod(method), path.TrimStart('/'));
        if (method == "POST")
        {
            var json = request?.ToJsonString(JsonOptions) ?? "{}";
            if (Encoding.UTF8.GetByteCount(json) > MaxRequestBytes)
            {
                throw new IOException(RequestLimitMessage);
            }
            message.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }

        using var timeout = new CancellationTokenSource(client.Timeout);
        using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        var responseBody = await ReadWorkerResponseAsync(response, timeout.Token) ?? throw new IOException(ResponseLimitMessage);

        var receipt = JsonNode.Parse(responseBody) as JsonObject
            ?? throw new JsonException("Worker returned a non-object response.");
        if (!response.IsSuccessStatusCode && receipt["ok"]?.GetValue<bool>() != false)
            throw new InvalidDataException($"Worker returned HTTP {(int)response.StatusCode} with a success receipt.");
        if (receipt["ok"]?.GetValue<bool>() != false && receipt["engine"]?.ToString() != WorkerDomain.EngineId(engine))
            throw new InvalidDataException("Worker identity differs from the requested engine.");
        ValidateReceipt(action, receipt);
        if (receipt["ok"]?.GetValue<bool>() == false)
        {
            Console.WriteLine(receipt.ToJsonString(JsonOptions));
            return 2;
        }
        if (action == WorkerAction.Generate)
        {
            var source = receipt["output"]!.GetValue<string>();
            var local = IsLoopback(client.BaseAddress) && File.Exists(source) ? Path.GetFullPath(source) : null;
            RecordWorkerExecution(receipt, request, local);
            if (options.ContainsKey("output") || (request?["output"] is null && local is not null))
            {
                var destination = options.TryGetValue("output", out var output) ? Path.GetFullPath(output)
                    : OutputDirectory.For($"{engine}-{Guid.NewGuid():N}.wav");
                if (!destination.Equals(local, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                    CompactAudioCodec.Publish(destination, stream =>
                    {
                        using var input = File.OpenRead(source);
                        input.CopyTo(stream);
                        return true;
                    });
                    try { RecordWorkerExecution(receipt, request, destination); }
                    catch { File.Delete(destination); throw; }
                    receipt["output"] = destination;
                }
            }
        }

        Console.WriteLine(receipt.ToJsonString(JsonOptions));
        return receipt["ok"]?.GetValue<bool>() == false ? 2 : 0;
    }

    private static int RunPowerTorch(string[] args)
    {
        if (args.Length != 0 && args[0] != "probe")
        {
            throw new ArgumentException($"Unknown PowerTorch command '{args[0]}'.");
        }

        var cpu = new CpuBackend().GetCapabilities();
        using var directMl = DirectMLBackend.Create();
        directMl.SelfTest();
        var accelerator = directMl.GetCapabilities();
        var cuda = new PowerTorch.BackendCapability(
            Device.Cuda(),
            "PowerTorch.Cuda",
            "native CUDA backend not implemented",
            false,
            [],
            new Dictionary<string, bool>());
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = cpu.IsAvailable && accelerator.IsAvailable,
            runtime = Environment.Version.ToString(),
            pin = "22857cfac32eacdd6f9fa0dd0642ec152e4a1312",
            cpu,
            directMl = accelerator,
            cuda,
        }, JsonOptions));
        return cpu.IsAvailable && accelerator.IsAvailable ? 0 : 2;
    }

    private static int RunSpeech(string[] args)
    {
        const string engine = "wingen.speech";
        if (args.Length == 0 || args[0] is not ("generate" or "voices")) throw new ArgumentException("Expected speech generate or speech voices.");
        var options = ParseOptions(args[1..]);
        if (args[0] == "voices")
        {
            if (options.Count != 1) throw new ArgumentException("Expected only --voices ARCHIVE.");
            Console.WriteLine(JsonSerializer.Serialize(new { engine, voices = Speech.Voices(Require(options, "voices")) }, JsonOptions));
            return 0;
        }
        if (options.Keys.Any(k => k is not ("model" or "voices" or "vocab" or "voice" or "text" or "phonemes" or
            "g2p-config" or "lexicon" or "espeak-root" or "provider" or "device" or "allow-cpu-nodes" or "speed" or "output" or
            "continuous" or "trim" or "sentence-pause" or "clause-pause")))
            throw new ArgumentException("Unrecognized speech option.");
        string output = Path.GetFullPath(Require(options, "output"));
        string manifest = output + ".manifest.json";
        if (!output.EndsWith(".wav", StringComparison.OrdinalIgnoreCase) || Path.Exists(output) ||
            Path.Exists(manifest) || Path.Exists(Path.ChangeExtension(output, ".bitcube.json")))
            throw new IOException("Choose a new WAV, manifest and Bitcube destination.");
        var folder = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(folder);
        var provider = Require(options, "provider");
        int device = GetInt(options, "device");
        var voice = Require(options, "voice");
        var speed = float.Parse(options.GetValueOrDefault("speed", "1"), System.Globalization.CultureInfo.InvariantCulture);
        string model = Require(options, "model");
        using var graph = File.OpenRead(model);
        var continuous = GetBool(options, "continuous");
        var trim = GetBool(options, "trim", true);
        var sentencePause = double.Parse(options.GetValueOrDefault("sentence-pause", "0.25"), System.Globalization.CultureInfo.InvariantCulture);
        var clausePause = double.Parse(options.GetValueOrDefault("clause-pause", "0.1"), System.Globalization.CultureInfo.InvariantCulture);
        var take = Speech.Generate(model, Require(options, "voices"), options.GetValueOrDefault("vocab", ""),
            voice, options.GetValueOrDefault("text", ""), options.GetValueOrDefault("phonemes", ""),
            options.GetValueOrDefault("g2p-config", ""), options.GetValueOrDefault("lexicon", ""),
            options.GetValueOrDefault("espeak-root", ""), speed, provider, device, GetBool(options, "allow-cpu-nodes"), folder,
            continuous, trim, sentencePause, clausePause);
        var placement = take.Placement;
        using var process = Process.GetCurrentProcess();
        long peak = process.PeakWorkingSet64;
        var duration = take.Audio.Length / 24000d;
        var receipt = VibeVoiceGenerator.PublishGeneration(output, take.Audio, engine, new JsonObject
        {
            ["requestedProvider"] = placement.RequestedProvider,
            ["actualExecutionProviders"] = JsonSerializer.SerializeToNode(placement.ActualExecutionProviders),
            ["gpuAdapter"] = placement.GpuAdapter,
            ["modelPrecision"] = placement.ModelPrecision,
            ["cpuFallbackOperations"] = placement.CpuFallbackOperations,
            ["peakRamBytes"] = peak,
            ["peakVramBytes"] = placement.PeakVramBytes,
            ["modelLoadMs"] = placement.ModelLoadMs,
            ["timeToFirstAudioMs"] = take.FirstAudioMs,
            ["realTimeFactor"] = take.ElapsedMs / 1000 / duration,
            ["generatedSampleCount"] = take.Audio.Length
        }, (sha256, execution, bitcubePath) => new
        {
            ok = true, synthesizedSpeech = true, engine, runtime = "fonnx",
            fonnxVersion = typeof(Fonnx.Native.Runtime).Assembly.GetName().Version?.ToString(),
            modelSha256 = Convert.ToHexStringLower(SHA256.HashData(graph)), profile = provider, placement, voice, speed,
            continuous, trim = trim && !continuous, sentencePause, clausePause, take.EffectiveSpeed,
            take.LexiconHits, take.EspeakWords, take.Windows, take.ElapsedMs, take.InferenceMs,
            firstWindowMs = take.FirstAudioMs, take.Phonemes, take.Timings,
            output, sha256, sampleRate = 24000, samples = take.Audio.Length, durationSeconds = duration,
            manifest, bitcubePath, executionBitcube = execution
        });
        Console.WriteLine(JsonSerializer.Serialize(receipt, JsonOptions));
        return 0;
    }

    private static async Task<int> RunVibeVoiceAsync(string[] args)
    {
        if (args.Length == 0)
        {
            throw new ArgumentException("vibevoice requires capability, synthetic, or generate.");
        }

        if (args[0] == "synthetic")
        {
            var syntheticOptions = ParseOptions(args[1..]);
            var receipt = VibeVoiceRuntime.RunSyntheticValidation(
                syntheticOptions.GetValueOrDefault("tokenizer-dir"));
            Console.WriteLine(JsonSerializer.Serialize(receipt, JsonOptions));
            return receipt.Ok ? 0 : 2;
        }

        if (args[0] == "generate")
        {
            var generationOptions = ParseOptions(args[1..]);
            JsonObject? request = null;
            if (generationOptions.TryGetValue("request", out string? requestPath))
            {
                request = await ReadObjectAsync(requestPath);
            }
            string Value(string name, string? fallback = null)
            {
                if (generationOptions.TryGetValue(name, out string? direct))
                {
                    return direct;
                }
                string? requestValue = request?[name.Replace('-', '_')]?.ToString();
                return requestValue ?? fallback
                    ?? throw new ArgumentException(
                        $"Missing required option --{name}.");
            }
            string voiceRoot = Value(
                "voice-root",
                request?["voice_root"]?.GetValue<string>()
                    ?? Directory.GetCurrentDirectory());
            string modelDirectory = Value(
                "model-dir",
                request?["model_dir"]?.GetValue<string>());
            string tokenizerDirectory = Value(
                "tokenizer-dir",
                request?["tokenizer"]?.GetValue<string>()
                    ?? Path.Combine(modelDirectory, "tokenizer"));
            string[] voiceReferences =
                generationOptions.TryGetValue("voice-refs", out string? directVoiceRefs)
                    ? directVoiceRefs.Split(
                        ';',
                        StringSplitOptions.RemoveEmptyEntries |
                        StringSplitOptions.TrimEntries)
                    : request?["voiceRefs"]?.AsArray()
                        .Select(item => item!.GetValue<string>())
                        .ToArray() ?? [];
            if (!Value("provider", request?["execution"]?["backend"]?.ToString() ?? "cpu").Equals("cpu", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Native PowerTorch VibeVoice currently requires the CPU provider.");
            var requestOptions = new VibeVoiceGenerationOptions(
                modelDirectory,
                tokenizerDirectory,
                voiceRoot,
                Value(
                    "script",
                    request?["scriptText"]?.GetValue<string>()),
                voiceReferences,
                generationOptions.GetValueOrDefault("output") ?? request?["output"]?.GetValue<string>()
                    ?? OutputDirectory.For($"vibevoice-{Guid.NewGuid():N}.wav"),
                int.Parse(Value(
                    "max-new-tokens",
                    request?["maxNewTokens"]?.ToString() ?? "256")),
                double.Parse(Value(
                    "max-seconds",
                    request?["maxSeconds"]?.ToString() ?? "30"),
                    System.Globalization.CultureInfo.InvariantCulture),
                double.Parse(Value(
                    "cfg-scale",
                    request?["cfgScale"]?.ToString() ?? "1.3"),
                    System.Globalization.CultureInfo.InvariantCulture),
                int.Parse(Value(
                    "inference-steps",
                    request?["inferenceSteps"]?.ToString() ?? "20")),
                int.Parse(Value(
                    "seed",
                    request?["seed"]?.ToString() ?? "0")),
                double.Parse(Value(
                    "timeout-seconds",
                    request?["timeoutSeconds"]?.ToString() ?? "600"),
                    System.Globalization.CultureInfo.InvariantCulture));
            VibeVoiceGenerator.ValidateOptions(requestOptions);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(requestOptions.TimeoutSeconds));
            await using var generator =
                await VibeVoiceGenerator.LoadAsync(modelDirectory, deadline.Token);
            var generation = await generator.GenerateAsync(requestOptions, deadline.Token);
            Console.WriteLine(JsonSerializer.Serialize(
                generation,
                JsonOptions));
            return generation.Ok ? 0 : 2;
        }

        if (args[0] != "capability")
        {
            throw new ArgumentException($"Unknown vibevoice command '{args[0]}'.");
        }
        var options = ParseOptions(args[1..]);
        var receiptCapability = VibeVoiceRuntime.Inspect(
            Require(options, "model-dir"),
            options.GetValueOrDefault("tokenizer-dir"),
            options.GetValueOrDefault("script"),
            options.GetValueOrDefault("voice-root"),
            options.TryGetValue("voice-refs", out string? capabilityVoiceRefs)
                ? capabilityVoiceRefs.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                : null);
        Console.WriteLine(JsonSerializer.Serialize(receiptCapability, JsonOptions));
        return receiptCapability.GenerationReady ? 0 : 2;
    }

    private static async Task<int> RunMxcAsync(string[] args)
    {
        if (args.Length == 0)
        {
            throw new ArgumentException("mxc requires probe or run.");
        }

        if (args[0] == "probe")
        {
            var support = MxcPlatform.GetPlatformSupport();
            var available = MxcPlatform.GetAvailableBackends();
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                ok = true,
                supported = support.IsSupported,
                reason = support.Reason,
                nativeVersion = MxcPlatform.NativeVersion,
                methods = support.AvailableMethods.Select(x => x.ToString().ToLowerInvariant()),
                backends = available.Select(x => new
                {
                    backend = x.Backend.ToString(),
                    tier = x.Tier?.ToString(),
                    capabilities = x.Capabilities.Select(y => y.ToString()),
                    x.Warnings,
                }),
            }, JsonOptions));
            return support.IsSupported ? 0 : 2;
        }

        if (args[0] != "run")
        {
            throw new ArgumentException($"Unknown mxc command '{args[0]}'.");
        }

        var options = ParseOptions(args[1..]);
        var command = Require(options, "command");
        var backend = options.GetValueOrDefault("backend") ?? "processcontainer";
        var timeoutMs = GetInt(options, "timeout-ms", 120_000);
        var request = new ContainerRequest(command)
        {
            TimeoutMs = (uint)timeoutMs,
            InheritDefaultEnvironment = true,
            Containment = CreateContainment(backend, options),
            Filesystem = CreateFilesystemPolicy(options),
            Network = CreateNetworkPolicy(options),
        };
        var result = await MxcContainer.RunAsync(request);
        Console.Out.Write(result.Stdout);
        Console.Error.Write(result.Stderr);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = !result.TimedOut && result.ExitCode == 0,
            exitCode = result.ExitCode,
            timedOut = result.TimedOut,
            warnings = result.Warnings,
        }, JsonOptions));
        return result.TimedOut ? 124 : result.ExitCode;
    }

    private static int RunScore(string[] args)
    {
        var options = ParseOptions(args);
        var engine = WorkerDomain.ParseEngine(Require(options, "engine"));
        var weight = GetDouble(options, $"{WorkerDomain.EngineId(engine)}-weight", GetDouble(options, "weight", 1));
        var signals = new PlacementSignals(
            GetBool(options, "ok", true),
            GetBool(options, "output-writable", true),
            GetBool(options, "root-exists", true),
            GetBool(options, "model-exists", true),
            GetBool(options, "loaded"),
            GetBool(options, "worker-online"),
            GetDouble(options, "free-memory-gib"),
            GetInt(options, "cpu-cores"),
            GetDouble(options, "gpu-total-mib"),
            GetDouble(options, "gpu-free-mib"),
            GetDouble(options, "gpu-utilization"),
            GetBool(options, "native-host"),
            weight);
        var score = Placement.Score(engine, signals);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok = true,
            engine = WorkerDomain.EngineId(engine),
            weight,
            eligible = double.IsFinite(score),
            score = double.IsFinite(score) ? score : (double?)null,
        }, JsonOptions));
        return 0;
    }

    private static Containment CreateContainment(string backend, IReadOnlyDictionary<string, string> options) =>
        backend.ToLowerInvariant() switch
        {
            "process" => new Containment.Process(),
            "processcontainer" => new Containment.ProcessContainer(),
            "wslc" => new Containment.Wslc
            {
                Image = options.GetValueOrDefault("image") ?? "ubuntu:latest",
                CpuCount = options.TryGetValue("cpu", out var cpu) ? uint.Parse(cpu) : null,
                MemoryMb = options.TryGetValue("memory-mb", out var memory) ? ulong.Parse(memory) : null,
                Gpu = options.GetValueOrDefault("gpu") == "true",
                StoragePath = options.GetValueOrDefault("storage"),
            },
            _ => throw new ArgumentException($"Unsupported MXC backend '{backend}'."),
        };

    private static FilesystemPolicy CreateFilesystemPolicy(IReadOnlyDictionary<string, string> options)
    {
        var policy = new FilesystemPolicy();
        if (options.TryGetValue("readwrite", out var readwrite))
        {
            policy.ReadwritePaths.AddRange(readwrite.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        if (options.TryGetValue("readonly", out var readOnly))
        {
            policy.ReadonlyPaths.AddRange(readOnly.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        if (options.TryGetValue("deny", out var denied))
        {
            policy.DeniedPaths.AddRange(denied.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        return policy;
    }

    private static NetworkPolicy CreateNetworkPolicy(IReadOnlyDictionary<string, string> options) => new()
    {
        Egress = new NetworkEgressPolicy
        {
            Default = options.GetValueOrDefault("network-egress") == "allow" ? NetworkAction.Allow : NetworkAction.Deny,
        },
        Ingress = new NetworkIngressPolicy
        {
            Default = NetworkAction.Deny,
            HostLoopback = options.GetValueOrDefault("host-loopback") == "allow" ? NetworkAction.Allow : NetworkAction.Deny,
        },
    };

    private static void ValidateReceipt(WorkerAction action, JsonObject receipt)
    {
        if (receipt["ok"]?.GetValue<bool>() == false)
        {
            return;
        }
        if (action == WorkerAction.Load && receipt["loaded"]?.GetValue<bool>() != true)
        {
            throw new InvalidDataException("Worker load receipt does not report loaded=true.");
        }
        if (action == WorkerAction.Preflight && receipt["ready"]?.GetValue<bool>() != true)
        {
            throw new InvalidDataException("Worker preflight receipt does not report ready=true.");
        }
        if (action == WorkerAction.Generate &&
            (receipt["synthesizedSpeech"]?.GetValue<bool>() != true || string.IsNullOrWhiteSpace(receipt["output"]?.GetValue<string>())))
        {
            throw new InvalidDataException("Worker generation receipt is incomplete.");
        }
    }

    private static string DefaultWorkerUrl(WorkerEngine engine) =>
        $"http://127.0.0.1:{WorkerDomain.EnginePort(engine)}";

    private static async Task<JsonObject> ReadObjectAsync(string path)
    {
        await using var stream = File.OpenRead(path);
        if ((stream.CanSeek && stream.Length > MaxRequestBytes) ||
            await ReadBoundedBodyAsync(stream, MaxRequestBytes, CancellationToken.None) is not { } bytes)
        {
            throw new IOException(RequestLimitMessage);
        }
        using var buffer = new MemoryStream(bytes);
        var node = JsonNode.Parse(buffer, documentOptions: new JsonDocumentOptions { MaxDepth = 32 }) as JsonObject
            ?? throw new JsonException("Request file must contain a JSON object.");
        return node;
    }

    private static Dictionary<string, string> ParseOptions(string[] args)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < args.Length; index++)
        {
            var current = args[index];
            if (!current.StartsWith("--", StringComparison.Ordinal))
            {
                throw new ArgumentException($"Expected option name, got '{current}'.");
            }
            var name = current[2..];
            if (index + 1 >= args.Length || args[index + 1].StartsWith("--", StringComparison.Ordinal))
            {
                result[name] = "true";
            }
            else
            {
                result[name] = args[++index];
            }
        }
        return result;
    }

    private static string Require(IReadOnlyDictionary<string, string> options, string name) =>
        options.TryGetValue(name, out var value) && !string.IsNullOrWhiteSpace(value)
            ? value
            : throw new ArgumentException($"Missing required option --{name}.");

    private static int GetInt(IReadOnlyDictionary<string, string> options, string name, int fallback = 0) =>
        options.TryGetValue(name, out var value) ? int.Parse(value) : fallback;

    private static double GetDouble(IReadOnlyDictionary<string, string> options, string name, double fallback = 0) =>
        options.TryGetValue(name, out var value) ? double.Parse(value) : fallback;

    private static bool GetBool(IReadOnlyDictionary<string, string> options, string name, bool fallback = false) =>
        options.TryGetValue(name, out var value) ? bool.Parse(value) : fallback;

    private static void PrintHelp()
    {
        Console.WriteLine("""
wingen.audio version
wingen.audio output-dir
wingen.audio cube-layers --input WAV [--output JSON] --stem STEM --engine ENGINE [--label LABEL] [--png PNG] [--repo-root ROOT]
wingen.audio codec encode --input WAV [--output WAC] [--bits 2..8] [--sample-rate HZ] [--law linear|mulaw]
wingen.audio codec decode --input WAC [--output WAV]
wingen.audio codec measure --input WAV --decoded WAV
wingen.audio bitdot verify --input WAV --cube CUBE_V4_OR_V5_JSON [--bits 2..8] [--sample-rate HZ] [--law linear|mulaw]
wingen.audio bitdot pack --input WAV --cube CUBE_V4_OR_V5_JSON [--output BDT] [--bits 2..8] [--sample-rate HZ] [--law linear|mulaw]
wingen.audio bitdot unpack --input BDT [--output WAV] [--descriptors JSON] [--audio-payload WAC]
wingen.audio bitcube --input WAV [--output JSON] [--png PNG] [--spectrogram PNG] --stem STEM [--repo-root ROOT]
wingen.audio bitcube --input WAV --receipt MANIFEST --output BITCUBE_JSON
wingen.audio worker --action <status|preflight|load|unload|generate> --engine <vibevoice|personaplex> [--url URL] [--request FILE] [--output FILE] [--timeout SECONDS]
wingen.audio worker-server --engine ENGINE --listen http://127.0.0.1:PORT --upstream http://127.0.0.1:PORT [--timeout SECONDS]
wingen.audio mxc probe
wingen.audio powertorch probe
wingen.audio speech voices --voices ARCHIVE
wingen.audio speech generate --model ONNX --voices ARCHIVE [--vocab JSON] --voice NAME[:WEIGHT],... --provider cpu-reference|amd-windows|cpu|directml --output WAV [--device N] [--allow-cpu-nodes true] [--speed F] [--continuous true] [--trim false] [--sentence-pause SECONDS] [--clause-pause SECONDS] (--phonemes IPA | --text TEXT --g2p-config JSON --espeak-root DIR [--lexicon FILE_OR_DIR])
wingen.audio vibevoice capability --model-dir PATH [--tokenizer-dir PATH] [--script TEXT --voice-root PATH --voice-refs A;B]
wingen.audio vibevoice synthetic [--tokenizer-dir PATH]
wingen.audio vibevoice generate --request FILE [--voice-root PATH] | --model-dir PATH --script TEXT --voice-refs A;B [--output WAV] [options]
wingen.audio mxc run --command COMMAND [--backend process|processcontainer|wslc] [--readonly P1;P2] [--readwrite P1;P2] [--deny P1;P2] [--host-loopback allow] [--network-egress allow] [--timeout-ms MS] [--gpu true]
wingen.audio score --engine ENGINE --free-memory-gib N [--weight N] [--vibevoice-weight N] [--personaplex-weight N] [placement signals]
""");
    }

    private static bool IsLoopback(Uri uri) =>
        uri.IsLoopback && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps);
}
