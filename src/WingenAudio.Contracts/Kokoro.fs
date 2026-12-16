namespace WingenAudio.Contracts

open System
open System.IO
open System.IO.Compression
open System.Diagnostics
open System.Globalization
open System.Runtime.InteropServices
open System.Text
open System.Text.Json
open System.Text.RegularExpressions
open Microsoft.ML.OnnxRuntime
open Microsoft.ML.OnnxRuntime.Tensors
open Fonnx.Native

type KokoroTake =
    { Audio: single[]
      Phonemes: string
      LexiconHits: int
      EspeakWords: int
      Windows: int
      Placement: Placement
      FirstAudioMs: float
      ElapsedMs: float }

module Kokoro =
    // eSpeak owns process-wide state. Never switch dictionaries mid-utterance.
    let private gate = obj()
    [<UnmanagedFunctionPointer(CallingConvention.Cdecl)>]
    type private Initialize = delegate of int * int * nativeint * int -> int
    [<UnmanagedFunctionPointer(CallingConvention.Cdecl)>]
    type private SelectVoice = delegate of nativeint -> int
    [<UnmanagedFunctionPointer(CallingConvention.Cdecl)>]
    type private Translate = delegate of byref<nativeint> * int * int -> nativeint
    [<UnmanagedFunctionPointer(CallingConvention.Cdecl)>]
    type private Terminate = delegate of unit -> int

    let private utf8 text action =
        let p = Marshal.StringToCoTaskMemUTF8(text)
        try action p
        finally Marshal.FreeCoTaskMem p

    let private phonemize (text:string) (config:string) (lexicon:string) (espeak:string) =
        use settings = JsonDocument.Parse(File.ReadAllBytes config)
        let root = settings.RootElement
        let backend = root.GetProperty("backend").GetString()
        if backend <> "misaki-en" && backend <> "espeak" then
            invalidArg "config" "This native profile accepts Misaki English or eSpeak configurations."
        let language = root.GetProperty("espeak_language").GetString()
        let mutable flag = Unchecked.defaultof<JsonElement>
        if root.TryGetProperty("transformer", &flag) && flag.GetBoolean() then
            invalidArg "config" "Transformer G2P is not supported by the native lexicon."
        let fallback = not (root.TryGetProperty("espeak_fallback", &flag)) || flag.GetBoolean()
        if backend = "espeak" && not (String.IsNullOrEmpty lexicon) then
            invalidArg "lexicon" "Use an English lexicon only with a Misaki English profile."
        if backend = "misaki-en" then
            let expected = if root.GetProperty("british").GetBoolean() then "en-gb" else "en-us"
            if language <> expected then invalidArg "config" "Misaki and eSpeak dialects disagree."
            let file = Path.GetFileName lexicon
            if (file.StartsWith("gb_") && language <> "en-gb") || (file.StartsWith("us_") && language <> "en-us") then
                invalidArg "lexicon" "Select a lexicon matching the configured English dialect."
        let mutable custom = Unchecked.defaultof<JsonElement>
        root.TryGetProperty("custom_entries", &custom) |> ignore
        use dictionary = JsonDocument.Parse(if String.IsNullOrEmpty lexicon then "{}" else File.ReadAllText lexicon)
        let mutable hits, misses = 0, 0
        let lookup (word:string) (source:JsonElement) =
            let mutable entry = Unchecked.defaultof<JsonElement>
            if source.ValueKind = JsonValueKind.Object && source.TryGetProperty(word, &entry) then
                if entry.ValueKind = JsonValueKind.Object then entry.TryGetProperty("DEFAULT", &entry) |> ignore
                if entry.ValueKind = JsonValueKind.String then Some(entry.GetString()) else None
            else None
        let path = Path.GetFullPath espeak
        if not (Directory.Exists(Path.Combine(path, "espeak-ng-data"))) then invalidArg "espeak" "Missing espeak-ng-data."
        let dll = NativeLibrary.Load(Path.Combine(path, "espeak-ng.dll"))
        try
            let init = Marshal.GetDelegateForFunctionPointer<Initialize>(NativeLibrary.GetExport(dll, "espeak_Initialize"))
            let select = Marshal.GetDelegateForFunctionPointer<SelectVoice>(NativeLibrary.GetExport(dll, "espeak_SetVoiceByName"))
            let convert = Marshal.GetDelegateForFunctionPointer<Translate>(NativeLibrary.GetExport(dll, "espeak_TextToPhonemes"))
            let stop = Marshal.GetDelegateForFunctionPointer<Terminate>(NativeLibrary.GetExport(dll, "espeak_Terminate"))
            if utf8 path (fun p -> init.Invoke(2, 0, p, 0x8000)) <= 0 then invalidArg "espeak" "Could not initialize eSpeak."
            try
                if utf8 language select.Invoke <> 0 then invalidArg "config" "Unsupported eSpeak language."
                let translate (m:Match) =
                    let token = m.Value.Replace('’', '\'')
                    let word = token.ToLowerInvariant()
                    match lookup token custom
                          |> Option.orElseWith (fun () -> lookup word custom)
                          |> Option.orElseWith (fun () -> lookup token dictionary.RootElement)
                          |> Option.orElseWith (fun () -> lookup word dictionary.RootElement) with
                    | Some pronunciation ->
                        hits <- hits + 1
                        pronunciation
                    | None when not fallback -> invalidArg "text" "A word was not in the lexicon and eSpeak fallback is disabled."
                    | None ->
                        misses <- misses + 1
                        utf8 m.Value (fun p ->
                            let mutable cursor = p
                            let result = StringBuilder()
                            while cursor <> 0n do
                                let before = cursor
                                let value = convert.Invoke(&cursor, 1, 2)
                                if value = 0n || cursor = before then invalidArg "text" "eSpeak could not advance."
                                result.Append(Marshal.PtrToStringUTF8(value)) |> ignore
                            result.ToString().Trim())
                Regex.Replace(text.Normalize(), @"\d+(?:[.,]\d+)+|[\p{L}\p{M}\d]+(?:['’][\p{L}\p{M}]+)*", MatchEvaluator translate), hits, misses
            finally stop.Invoke() |> ignore
        finally NativeLibrary.Free dll

    let private voiceMatrix (pack:ZipArchive) (name:string) =
        let entry = pack.GetEntry(name + ".npy")
        if isNull entry || entry.Length > 1024L * 1024L then invalidArg "voice" $"Invalid voice: {name}"
        use reader = new BinaryReader(entry.Open())
        if reader.ReadBytes(8) <> [|147uy;78uy;85uy;77uy;80uy;89uy;1uy;0uy|] then invalidArg "voice" "Expected NPY v1."
        let header = Encoding.ASCII.GetString(reader.ReadBytes(int (reader.ReadUInt16())))
        if not (header.Contains("'descr': '<f4'") && header.Contains("'fortran_order': False") &&
                header.Contains("'shape': (510, 1, 256)")) then invalidArg "voice" "Expected [510,1,256] little-endian float32 styles."
        let values = Array.zeroCreate<single> (510 * 256)
        reader.BaseStream.ReadExactly(MemoryMarshal.AsBytes(values.AsSpan()))
        if reader.BaseStream.ReadByte() <> -1 || not (Array.forall Single.IsFinite values) then invalidArg "voice" "Corrupt voice matrix."
        values

    let private blend (path:string) (spec:string) =
        use pack = ZipFile.OpenRead(path)
        let voices = spec.Split(',')
        if voices.Length > 8 then invalidArg "voice" "Blend at most eight voices."
        let combined = Array.zeroCreate<single> (510 * 256)
        let mutable total = 0.f
        for part in voices do
            let pieces = part.Split(':')
            let weight = if pieces.Length = 1 then 1.f else Single.Parse(pieces[1], CultureInfo.InvariantCulture)
            if pieces.Length > 2 || not (Single.IsFinite weight) || weight <= 0.f || weight > 1.f then
                invalidArg "voice" "Expected voice[:weight] with 0 < weight <= 1."
            let matrix = voiceMatrix pack pieces[0]
            total <- total + weight
            for i in 0 .. matrix.Length - 1 do combined[i] <- combined[i] + matrix[i] * weight
        combined |> Array.map (fun x -> x / total)

    let private tensor name (data:'a[]) (shape:int[]) =
        NamedOnnxValue.CreateFromTensor(name, DenseTensor<'a>(Memory<'a>(data), ReadOnlySpan<int>(shape)))

    [<CompiledName("Generate")>]
    let generate model voices vocab voice (text:string) (phonemes:string) config lexicon espeak
                 (speed:single) provider device mixed directory =
        let clock = Stopwatch.StartNew()
        if not (Single.IsFinite speed) || speed < 0.5f || speed > 2.f then invalidArg "speed" "Speed must be 0.5..2."
        if String.IsNullOrWhiteSpace text = String.IsNullOrWhiteSpace phonemes ||
           text.Length + phonemes.Length > 4096 then invalidArg "text" "Supply text or phonemes, up to 4096 characters."
        let raw, hits, misses =
            if String.IsNullOrWhiteSpace phonemes then lock gate (fun () -> phonemize text config lexicon espeak)
            else phonemes, 0, 0
        use cfg = JsonDocument.Parse(File.ReadAllBytes vocab)
        let ids = cfg.RootElement.GetProperty("vocab").EnumerateObject() |> Seq.map (fun p -> p.Name, p.Value.GetInt64()) |> dict
        let known = Regex.Replace(raw, @"\s+", " ").Trim() |> Seq.filter (fun c -> ids.ContainsKey(string c)) |> Seq.toArray
        if known.Length = 0 || known.Length > 4096 then invalidArg "phonemes" "Invalid phoneme count."
        let styles = blend voices voice
        use runtime = new Runtime(model, provider, device, mixed, directory, true)
        let session = runtime.Session
        let tokenName = if session.InputMetadata.ContainsKey "input_ids" then "input_ids" else "tokens"
        let audio = ResizeArray<single>()
        let mutable offset, windows, first = 0, 0, 0.
        while offset < known.Length do
            let mutable count = min 510 (known.Length - offset)
            if offset + count < known.Length then
                let space = Array.LastIndexOf(known, ' ', offset + count - 1, count)
                if space > offset then count <- space - offset
            let tokens = Array.zeroCreate<int64> (count + 2)
            for i in 0 .. count - 1 do tokens[i+1] <- ids[string known[offset+i]]
            let inputs =
                [| tensor tokenName tokens [|1;tokens.Length|]
                   tensor "style" styles[(count-1)*256..count*256-1] [|1;256|]
                   tensor "speed" [|speed|] [|1|] |]
            use outputs = session.Run(inputs)
            let samples = (Seq.head outputs).AsTensor<single>() |> Seq.toArray
            if samples.Length = 0 || audio.Count + samples.Length > 24000 * 600 ||
               not (Array.forall Single.IsFinite samples) then invalidArg "model" "Invalid Kokoro waveform."
            if windows = 0 then first <- clock.Elapsed.TotalMilliseconds
            audio.AddRange(samples)
            offset <- offset + count
            while offset < known.Length && known[offset] = ' ' do offset <- offset + 1
            windows <- windows + 1
        let elapsed = clock.Elapsed.TotalMilliseconds
        if not (Seq.exists (fun x -> abs x > 1.f / 32768.f) audio) then invalidArg "model" "Kokoro produced silence."
        { Audio = audio.ToArray(); Phonemes = String(known); LexiconHits = hits; EspeakWords = misses
          Windows = windows; Placement = runtime.Finish(); FirstAudioMs = first; ElapsedMs = elapsed }
