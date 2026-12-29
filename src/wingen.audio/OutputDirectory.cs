namespace WingenAudio;

internal static class OutputDirectory
{
    private const string Key = "WINGEN_AUDIO_OUTPUT_DIR";

    internal static string Resolve()
    {
        string? media = Environment.GetEnvironmentVariable("GENAI_MEDIA_ROOT")?.Trim();
        if (!string.IsNullOrEmpty(media))
        {
            if (!Path.IsPathFullyQualified(media))
                throw new ArgumentException("GENAI_MEDIA_ROOT must be an absolute directory.");
            return Path.GetFullPath(Path.Combine(media, "audio", "wingen_audio"));
        }
        string? file = Environment.GetEnvironmentVariable("WINGEN_AUDIO_ENV_FILE");
        file = string.IsNullOrWhiteSpace(file)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Wingen Audio", ".env")
            : Path.GetFullPath(file);
        string? root = null;
        if (File.Exists(file))
        {
            foreach (string line in File.ReadLines(file))
            {
                int equals = line.IndexOf('=');
                if (equals < 0 || line[..equals].Trim() != Key) continue;
                root = line[(equals + 1)..].Trim();
                if (root.Length >= 2 && (root[0] == '"' || root[0] == (char)39) && root[^1] == root[0])
                    root = root[1..^1];
            }
        }
        if (string.IsNullOrWhiteSpace(root)) root = Environment.GetEnvironmentVariable(Key);
        if (string.IsNullOrWhiteSpace(root))
            root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments, Environment.SpecialFolderOption.DoNotVerify), "Wingen Audio");
        if (!Path.IsPathFullyQualified(root)) throw new ArgumentException($"{Key} must be an absolute path.");
        return Path.GetFullPath(root);
    }

    internal static string For(string filename)
    {
        string root = Resolve();
        Directory.CreateDirectory(root);
        return Path.Combine(root, Path.GetFileName(filename));
    }
}
