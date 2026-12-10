# one-npm-check

Scan an npm package’s declared entry points and its installed production dependencies for One native compatibility.

```sh
bunx one-npm-check <npm-package> [version-or-tag] [--debug] [--trace]
```

The scan prefers ESM entries and falls back to default entries. It follows statically resolvable relative module imports and re-exports from those entries. It skips `react` and `react-dom`. Dependencies install in a temporary directory with lifecycle scripts disabled. Finding paths are relative to the scan directory. The scanner prints that directory at the end and keeps it so you can inspect the source. The directory contains a plain-text `findings.log`. Pass `--trace` to include import chains in the terminal and log.

The scanner flags unsupported members on inferred DOM refs and query results, React DOM portals, and unsupported range and selection members. Findings marked `possible-element-api` or `possible-canvas-context` need a receiver type check.

For CSS diagnostics, the scanner uses the installed One CLI. Set `ONE_CLI_PREFIX` if One is installed outside `$HOME/.local`.

Exit codes are `0` for no findings, `1` for compatibility findings, and `2` for an incomplete install or scan.
