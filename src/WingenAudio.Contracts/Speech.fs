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
open Fonnx.Native

[<Struct>]
type SpeechTiming =
    { Phoneme: string
      StartSample: int
      EndSample: int }

type SpeechTake =
    { Audio: single[]
      Phonemes: string
      Timings: SpeechTiming[]
      EffectiveSpeed: single
      LexiconHits: int
      EspeakWords: int
      Windows: int
      Placement: Placement
      FirstAudioMs: float
      InferenceMs: float
      ElapsedMs: float }

module Speech =
    [<Literal>]
    let SampleRate = 24000
    [<Literal>]
    let private limit = 510
    [<Literal>]
    let private maxSamples = SampleRate * 600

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
        let english = backend = "misaki-en"
        if english then
            let expected = if root.GetProperty("british").GetBoolean() then "en-gb" else "en-us"
            if language <> expected then invalidArg "config" "Misaki and eSpeak dialects disagree."
            let file = Path.GetFileName lexicon
            if (file.StartsWith("gb_") && language <> "en-gb") || (file.StartsWith("us_") && language <> "en-us") then
                invalidArg "lexicon" "Select a lexicon matching the configured English dialect."
        let mutable custom = Unchecked.defaultof<JsonElement>
        root.TryGetProperty("custom_entries", &custom) |> ignore
        let dictionary = Collections.Generic.Dictionary<string,string>(StringComparer.Ordinal)
        let load path =
            use doc = JsonDocument.Parse(File.ReadAllBytes path)
            for item in doc.RootElement.EnumerateObject() do
                let value =
                    if item.Value.ValueKind = JsonValueKind.Object then item.Value.GetProperty("DEFAULT")
                    else item.Value
                if value.ValueKind = JsonValueKind.String then
                    dictionary.TryAdd(item.Name, value.GetString()) |> ignore
        if Directory.Exists lexicon then
            let region = if language = "en-gb" then "gb" else "us"
            for tier in ["gold"; "silver"] do load (Path.Combine(lexicon, $"{region}_{tier}.json"))
        elif not (String.IsNullOrEmpty lexicon) then load lexicon
        let mutable hits, misses = 0, 0
        let lookup (word:string) =
            let mutable entry = Unchecked.defaultof<JsonElement>
            if custom.ValueKind = JsonValueKind.Object && custom.TryGetProperty(word, &entry) then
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
                let translate (m:Match) next =
                    let token =
                        match m.Value with
                        | "%" when english -> "percent"
                        | "&" when english -> "and"
                        | "+" when english -> "plus"
                        | "@" when english -> "at"
                        | value -> value.Replace('’', '\'')
                    let word = token.ToLowerInvariant()
                    let resolve () =
                        let vowel = next |> Option.exists (fun (c:char) -> "AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻɐ".Contains c)
                        match word with
                        | "the" when english -> Some(if vowel then "ði" else "ðə")
                        | "to" when english && next.IsSome -> Some(if vowel then "tʊ" else "tə")
                        | "an" when english -> Some "ɐn"
                        | "a" when english && next.IsSome -> Some "ɐ"
                        | _ ->
                            match dictionary.TryGetValue token with
                            | true, value -> Some value
                            | _ ->
                                match dictionary.TryGetValue word with
                                | true, value -> Some value
                                | _ -> None
                    let pronunciation =
                        if m.Groups[1].Success then Some m.Groups[1].Value
                        else lookup token |> Option.orElseWith (fun () -> lookup word) |> Option.orElseWith resolve
                    match pronunciation with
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
                            let ipa = result.ToString().Trim()
                            if ipa.Length = 0 then invalidArg "text" $"No pronunciation for '{token}'."
                            if not english then ipa
                            else
                                let mapped =
                                    ipa.Replace("aɪ","I").Replace("aʊ","W").Replace("eɪ","A").Replace("ɔɪ","Y")
                                       .Replace("dʒ","ʤ").Replace("tʃ","ʧ").Replace("ɚ","əɹ").Replace("r","ɹ")
                                if language = "en-gb" then mapped.Replace("əʊ","Q").Replace("eə","ɛː")
                                else mapped.Replace("oʊ","O").Replace("ɜːɹ","ɜɹ").Replace("ɜː","ɜɹ").Replace("ː",""))
                let source = text.Normalize()
                let tokens = Regex.Matches(source, @"\[[^\]]+\]\(/([^/)]+)/\)|\d+(?:[.,]\d+)+|[\p{L}\p{M}\d]+(?:['’][\p{L}\p{M}]+)*|[%&+@]")
                let spoken = Array.zeroCreate<string> tokens.Count
                // Resolve right-to-left so articles can use the next sound, not its spelling.
                for i = tokens.Count-1 downto 0 do
                    let after = tokens[i].Index + tokens[i].Length
                    let next =
                        if i+1 < tokens.Count && String.IsNullOrWhiteSpace(source[after .. tokens[i+1].Index-1]) then
                            spoken[i+1].TrimStart('ˈ','ˌ') |> Seq.tryHead
                        else None
                    spoken[i] <- translate tokens[i] next
                let result = StringBuilder()
                let mutable offset = 0
                for i = 0 to tokens.Count-1 do
                    result.Append(source, offset, tokens[i].Index-offset).Append(spoken[i]) |> ignore
                    offset <- tokens[i].Index + tokens[i].Length
                result.Append(source, offset, source.Length-offset).ToString(), hits, misses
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

    [<CompiledName("Voices")>]
    let voices path =
        use pack = ZipFile.OpenRead path
        pack.Entries
        |> Seq.filter (fun e -> e.FullName = e.Name && e.Name.EndsWith(".npy", StringComparison.Ordinal))
        |> Seq.map (fun e -> Path.GetFileNameWithoutExtension e.Name)
        |> Seq.sort
        |> Seq.toArray

    let private blend (path:string) (spec:string) =
        use pack = ZipFile.OpenRead(path)
        let voices = spec.Split(',', StringSplitOptions.TrimEntries)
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
        for i = 0 to combined.Length-1 do combined[i] <- combined[i] / total
        combined

    let private pause (c: char) sentence clause =
        if ".!?…".Contains c then sentence
        elif ",;:".Contains c then clause
        else 0

    // Score legal cuts by number of passes, boundary quality and length balance.
    let private batches (text: string) = seq {
        let n = text.Length
        let cost = Array.zeroCreate<int64> (n+1)
        let cut = Array.zeroCreate<int> n
        for start = n-1 downto 0 do
            let mutable best = Int64.MaxValue
            for finish = min n (start+limit) downto start+1 do
                if finish = n || text[finish] = ' ' || finish = start+limit then
                    let gap = finish < n && text[finish] = ' '
                    let next = if gap then finish+1 else finish
                    let penalty =
                        if finish = n then 0L
                        elif not gap then 100000000L
                        elif ".!?…".Contains text[finish-1] then 0L
                        elif ",;:".Contains text[finish-1] then 1000000L
                        else 3000000L
                    let length = int64 (finish-start)
                    let score = cost[next] + 1000000000000L + penalty + length*length
                    if score < best then
                        best <- score
                        cut[start] <- finish
            cost[start] <- best
        let mutable start = 0
        while start < n do
            let finish = cut[start]
            yield text.Substring(start, finish-start), finish < n
            start <- if finish < n && text[finish] = ' ' then finish+1 else finish
    }

    let private energy (samples:single[]) first last =
        let mutable sum = 0.
        for i = first to last-1 do
            let s = float samples[i]
            sum <- sum + s*s
        sum

    let private trimRange (samples:single[]) =
        let frames =
            Array.init (samples.Length / 512 + 1) (fun i ->
                let mid = i * 512
                energy samples (max 0 (mid-1024)) (min samples.Length (mid+1024)))
        let threshold = Array.max frames * 1e-6
        let active x = max x (2048. * 1e-10) > threshold
        512 * Array.findIndex active frames, min samples.Length (512 * (1 + Array.findIndexBack active frames))

    let private quietJoin (piece:string) (samples:single[]) (edges:int[]) floor target =
        let candidates reach (marks:string) shift =
            [ for i = max floor (target-reach) to min (piece.Length-1) (target+reach-1) do
                if i+shift > floor && i+shift < piece.Length && marks.Contains piece[i] then yield i+shift ]
        let choices =
            match candidates 70 ".!?…" 1 with
            | [] -> candidates 12 " " 0
            | ends -> ends
        if choices.IsEmpty then target
        else
            choices |> List.minBy (fun i ->
                let a, b = max 0 (edges[i]-480), min samples.Length (edges[i]+480)
                energy samples a b / float (b-a))

    // Only add missing silence. Adjacent marks must never pad the same gap twice.
    let private addPauses sentence clause (audio:single[]) (times:SpeechTiming[]) =
        let frame = SampleRate / 100
        if times.Length = 0 || audio.Length < frame || (sentence = 0 && clause = 0) then audio, times
        else
            let levels = Array.init (audio.Length/frame) (fun i -> energy audio (i*frame) ((i+1)*frame))
            let threshold = Array.max levels * 1e-4
            let quiet i = i >= 0 && i < levels.Length && levels[i] <= threshold
            let gaps = ResizeArray<int * int>()
            let mutable used, total = -1, audio.Length
            for t in times do
                let wanted = pause t.Phoneme[0] sentence clause
                if wanted > 0 then
                    let at = t.EndSample/frame
                    let mutable d = 0
                    while d <= 15 && not (quiet (at-d) || quiet (at+d)) do d <- d+1
                    if d <= 15 then
                        let center = if quiet (at-d) then at-d else at+d
                        if center > used then
                            let mutable a, b = center, center
                            while quiet (a-1) do a <- a-1
                            while quiet (b+1) do b <- b+1
                            used <- b
                            let missing = wanted - (b-a+1)*frame
                            if missing > 0 then
                                total <- total + missing
                                if total > maxSamples then invalidArg "pause" "Output exceeds ten minutes."
                                gaps.Add(((a+b+1)/2)*frame, missing)
            if gaps.Count = 0 then audio, times
            else
                let result = Array.zeroCreate<single> total
                let mutable cut, shift = 0, 0
                for pos, extra in gaps do
                    Array.Copy(audio, cut, result, cut+shift, pos-cut)
                    cut <- pos
                    shift <- shift + extra
                Array.Copy(audio, cut, result, cut+shift, audio.Length-cut)
                let mutable gap, delta = 0, 0
                let move sample =
                    while gap < gaps.Count && fst gaps[gap] <= sample do
                        delta <- delta + snd gaps[gap]
                        gap <- gap+1
                    sample + delta
                result, times |> Array.map (fun t -> { t with StartSample = move t.StartSample; EndSample = move t.EndSample })

    [<CompiledName("Generate")>]
    let generate model voices vocab voice (text:string) (phonemes:string) config lexicon espeak
                 (speed:single) provider device mixed directory continuous trim sentencePause clausePause =
        let clock = Stopwatch.StartNew()
        if not (Single.IsFinite speed) || speed < 0.5f || speed > 2.f then invalidArg "speed" "Speed must be 0.5..2."
        if String.IsNullOrWhiteSpace text = String.IsNullOrWhiteSpace phonemes ||
           text.Length + phonemes.Length > 4096 then invalidArg "text" "Supply text or phonemes, up to 4096 characters."
        let raw, hits, misses =
            if String.IsNullOrWhiteSpace phonemes then lock gate (fun () -> phonemize text config lexicon espeak)
            else phonemes, 0, 0
        let toSamples seconds =
            if not (seconds >= 0. && seconds <= 60.) then invalidArg "pause" "Expected 0..60 seconds."
            int (seconds * float SampleRate)
        let sentence, clause = toSamples sentencePause, toSamples clausePause
        let styles = blend voices voice
        use runtime = new Runtime(model, provider, device, mixed, directory, true)
        let graph = SpeechGraph(runtime.Session, vocab)
        if continuous && not graph.HasDurations then invalidArg "continuous" "Continuous speech requires a duration output."
        let known =
            Regex.Replace(raw, @"\s+", " ") |> String.filter graph.Contains
            |> fun s -> Regex.Replace(s.Trim(), " +", " ")
        if known.Length = 0 || known.Length > 4096 then invalidArg "phonemes" "Invalid phoneme count."
        let audio, times = ResizeArray<single>(), ResizeArray<SpeechTiming>()
        let mutable windows, first = 0, 0.
        let inference = Stopwatch()
        let run piece length =
            let style = styles.AsSpan((length-1)*256, 256).ToArray()
            inference.Start()
            let result = graph.Run(piece, style, speed)
            inference.Stop()
            if windows = 0 then first <- clock.Elapsed.TotalMilliseconds
            windows <- windows + 1
            result
        let append (samples:single[]) a b fade =
            if b <= a || b-a-fade > maxSamples-audio.Count then invalidArg "model" "Invalid speech window length."
            let offset = audio.Count
            for i = 0 to fade-1 do
                let weight = single i / single (max 1 (fade-1))
                let index = offset-fade+i
                audio[index] <- audio[index] * (1.f-weight) + samples[a+i] * weight
            CollectionsMarshal.SetCount(audio, offset + b-a-fade)
            samples.AsSpan(a+fade, b-a-fade).CopyTo(CollectionsMarshal.AsSpan(audio).Slice(offset))
        let align (piece:string) (edges:int[]) left right shift lo =
            let at i = Math.Clamp(edges[i]+shift, lo, audio.Count)
            for i = left to right-1 do
                times.Add { Phoneme = string piece[i]; StartSample = at i; EndSample = at (i+1) }
        if continuous then
            let mutable start = 0
            while start < known.Length do
                let origin, target = max 0 (start-60), min known.Length (start+300)
                let piece = known.Substring(origin, min known.Length (target+60) - origin)
                let samples, edges = run piece (min limit known.Length)
                let left = start-origin
                let right =
                    if target = known.Length then piece.Length
                    else quietJoin piece samples edges left (target-origin)
                let a, b = edges[left], edges[right]
                // Bound the crossfade by the adjoining phonemes and split it at the midpoint.
                let fade =
                    if times.Count = 0 then 0
                    else min 600 (min (audio.Count-times[times.Count-1].StartSample) (edges[left+1]-a))
                let offset = audio.Count-fade
                append samples a b fade
                let seam = offset+fade/2
                if fade > 0 then times[times.Count-1] <- { times[times.Count-1] with EndSample = seam }
                align piece edges left right (offset-a) seam
                start <- origin+right
        else
            for piece, more in batches known do
                let samples, edges = run piece piece.Length
                let a, b = if trim then trimRange samples else 0, samples.Length
                let offset = audio.Count
                append samples a b 0
                if edges.Length > 0 then align piece edges 0 piece.Length (offset-a) offset
                if trim && more then
                    let gap = pause piece[piece.Length-1] sentence clause
                    if gap > maxSamples-audio.Count then invalidArg "pause" "Output exceeds ten minutes."
                    audio.AddRange(Array.zeroCreate<single> gap)
        let samples, timings = addPauses sentence clause (audio.ToArray()) (times.ToArray())
        let elapsed = clock.Elapsed.TotalMilliseconds
        if not (Array.exists (fun x -> abs x > 1.f / 32768.f) samples) then invalidArg "model" "Speech output is silent."
        { Audio = samples; Phonemes = known; Timings = timings; EffectiveSpeed = graph.EffectiveSpeed speed
          LexiconHits = hits; EspeakWords = misses; Windows = windows; Placement = runtime.Finish()
          FirstAudioMs = first; ElapsedMs = elapsed; InferenceMs = inference.Elapsed.TotalMilliseconds }
