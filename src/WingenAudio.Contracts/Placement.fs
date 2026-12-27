namespace WingenAudio.Contracts

open System

type WorkerEngine =
    | VibeVoice
    | PersonaPlex

module WorkerDomain =
    [<CompiledName("ParseEngine")>]
    let parseEngine (value: string) =
        match value.Trim().ToLowerInvariant() with
        | "vibevoice" -> VibeVoice
        | "personaplex" -> PersonaPlex
        | _ -> invalidArg (nameof value) $"Unknown worker engine '{value}'."

    [<CompiledName("EngineId")>]
    let engineId =
        function
        | VibeVoice -> "vibevoice"
        | PersonaPlex -> "personaplex"

    [<CompiledName("EnginePort")>]
    let enginePort =
        function
        | VibeVoice -> 8996
        | PersonaPlex -> 8997

    let internal requiredWorkerGiB =
        function
        | VibeVoice -> 26.0
        | PersonaPlex -> 18.0

type WorkerAction =
    | Status
    | Preflight
    | Load
    | Unload
    | Generate

module WorkerActionDomain =
    [<CompiledName("ParseAction")>]
    let parseAction (value: string) =
        match value.Trim().ToLowerInvariant() with
        | "status" -> Status
        | "preflight" -> Preflight
        | "load" -> Load
        | "unload" -> Unload
        | "generate" -> Generate
        | _ -> invalidArg (nameof value) $"Unknown worker action '{value}'."

    [<CompiledName("MethodAndPath")>]
    let methodAndPath =
        function
        | Status -> "GET", "/v1/status"
        | Preflight -> "GET", "/v1/preflight"
        | Load -> "POST", "/v1/load"
        | Unload -> "POST", "/v1/unload"
        | Generate -> "POST", "/v1/generate"

type PlacementSignals =
    { Ok: bool
      OutputWritable: bool
      RootExists: bool
      ModelExists: bool
      Loaded: bool
      WorkerOnline: bool
      FreeMemoryGiB: double
      CpuCores: int
      GpuTotalMiB: double
      GpuFreeMiB: double
      GpuUtilizationPercent: double
      HasNativeHost: bool
      Weight: double }

module Placement =
    [<CompiledName("Score")>]
    let score engine signals =
        if not (Double.IsFinite signals.Weight) || signals.Weight <= 0.0 then
            invalidArg (nameof signals) "Placement weight must be finite and positive."
        if
            not signals.Ok
            || not signals.OutputWritable
            || not signals.RootExists
            || not signals.ModelExists
            || signals.FreeMemoryGiB < WorkerDomain.requiredWorkerGiB engine
        then
            Double.NegativeInfinity
        else
            let mutable score =
                1.0
                + (if signals.Loaded then 20.0 elif signals.WorkerOnline then 4.0 else 0.0)

            if signals.GpuTotalMiB > 0.0 then
                score <- score + min 20.0 (signals.GpuTotalMiB / 1024.0)
                score <- score + min 12.0 (signals.GpuFreeMiB / 1024.0)
                score <- score + max 0.0 ((100.0 - signals.GpuUtilizationPercent) / 20.0)
            else
                score <- score + double signals.CpuCores / 8.0

            score <- score + signals.FreeMemoryGiB / 16.0

            if signals.HasNativeHost then
                score <- score + 3.0

            score * signals.Weight

open System.IO
open System.Text.Json.Nodes

module ExecutionCube =
    // Adjacent hues relate placement, memory, latency and output. Dot masks are stable without color.
    let private attributes =
        [| "requestedProvider",        "placement", 0x01, "#409CFF", "provider"
           "actualExecutionProviders", "placement", 0x09, "#37C5FF", "providers"
           "gpuAdapter",               "placement", 0x19, "#27D9D0", "adapter"
           "modelPrecision",           "placement", 0x1B, "#42DFAD", "dtype"
           "cpuFallbackOperations",    "placement", 0x3F, "#62CA86", "node runs"
           "peakRamBytes",             "memory",    0x47, "#AB8BFF", "bytes"
           "peakVramBytes",            "memory",    0xB8, "#D383FA", "bytes"
           "modelLoadMs",              "latency",   0x49, "#FFD469", "ms"
           "timeToFirstAudioMs",       "latency",   0xDB, "#FFAA4D", "ms"
           "realTimeFactor",           "latency",   0xE4, "#FF8057", "s/s"
           "generatedSampleCount",     "output",    0xFF, "#E778AD", "samples" |]

    [<CompiledName("Create")>]
    let create (sha:string) (metrics:JsonObject) =
        let cells = JsonArray()
        let groups = attributes |> Array.map (fun (_,g,_,_,_) -> g) |> Array.distinct
        let rows = Array.zeroCreate<int> groups.Length
        for key, group, mask, color, unit in attributes do
            let value = metrics[key]
            let x = Array.IndexOf(groups, group)
            let cell = JsonObject()
            let status, rgb =
                if isNull value then "unavailable", color
                elif key = "cpuFallbackOperations" && value.GetValue<int>() > 0 then "mixed", "#FF5061"
                elif key = "realTimeFactor" && value.GetValue<float>() > 1.0 then "slower-than-real-time", "#F74796"
                else "reported", color
            cell["attribute"] <- JsonValue.Create key
            cell["relation"] <- JsonValue.Create group
            cell["glyph"] <- JsonValue.Create(string (char (0x2800 + mask)))
            cell["color"] <- JsonValue.Create rgb
            cell["status"] <- JsonValue.Create status
            cell["unit"] <- JsonValue.Create unit
            cell["value"] <- if isNull value then null else value.DeepClone()
            cell["x"] <- JsonValue.Create x
            cell["y"] <- JsonValue.Create rows[x]
            cell["z"] <- JsonValue.Create(if isNull value then 0 elif status = "reported" then 1 else 2)
            rows[x] <- rows[x] + 1
            cells.Add cell
        let cube = JsonObject()
        cube["schema"] <- JsonValue.Create "wingen.bitdot.execution.v1"
        cube["sourceSha256"] <- JsonValue.Create sha
        cube["axes"] <- JsonNode.Parse("""["relation","attribute","evidence"]""")
        cube["cells"] <- cells
        cube

    [<CompiledName("Validate")>]
    let validate (sha:string) (samples:int64) (execution:JsonObject) =
        let metrics = JsonObject()
        match execution["cells"] with
        | :? JsonArray as cells when cells.Count = attributes.Length ->
            for i in 0 .. attributes.Length - 1 do
                let key, _, _, _, _ = attributes[i]
                match cells[i] with
                | :? JsonObject as cell ->
                    if not (isNull cell["value"]) then metrics[key] <- cell["value"].DeepClone()
                | _ -> raise (InvalidDataException "Invalid execution cell.")
        | _ -> raise (InvalidDataException "Invalid execution cell count.")
        if not (JsonNode.DeepEquals(execution, create sha metrics)) then
            raise (InvalidDataException "Execution Bitcube does not match the source or attribute schema.")
        let count = metrics["generatedSampleCount"]
        if not (isNull count) && count.ToString() <> string samples then
            raise (InvalidDataException "Execution and audio sample counts disagree.")

    [<CompiledName("Publish")>]
    let publish (wav:string) (engine:string) (execution:JsonObject) (target:string) =
        if Path.Exists target then raise (IOException $"Execution cube already exists: {target}")
        let stage = target + "." + Guid.NewGuid().ToString("N") + ".stage"
        try
            let result = CubeLayers.generate wav stage "" (Path.GetFileNameWithoutExtension wav) engine engine ""
            let cube = JsonNode.Parse(File.ReadAllText stage).AsObject()
            let samples = int64 (Math.Round(result.DurationSeconds * float (cube["sample_rate"].GetValue<int>())))
            validate result.SourceSha256 samples execution
            cube.Remove("pngUrl") |> ignore
            cube.Remove("wavUrl") |> ignore
            cube["executionBitcube"] <- execution.DeepClone()
            File.WriteAllText(stage, cube.ToJsonString())
            File.Move(stage, target)
            target
        finally File.Delete stage
