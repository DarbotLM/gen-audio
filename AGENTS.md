# Gen-Audio

Use `scripts/build-tauri-windows.ps1 -Mode Full` for a Windows release. Run the affected engine or worker directly. Verify provider identity and inspect the actual audio or transcript.

## Working agreements

- Inspect the implementation, Git history, stashes, ignored files and local changes before editing. Reuse existing code and remove duplication at its source. Verify claims in comments and reports against live behavior.
- Use direct commands and the existing PowerShell release process. Keep one working checkout. Do not create snapshots, backup copies, stubs or throwaway scripts.
- Do not add or expand tests, test scripts, harnesses, mocks or fixtures. Leave existing tests alone unless explicitly asked to change them.
- Validate by running the actual product with real inputs. Inspect the output, errors and logs. Report what ran and any limitations. Do not run test suites unless explicitly requested.
