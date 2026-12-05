# mindustry-mod-index

Self-maintained Mindustry mod index and daily download/star snapshot repository for [Xenon](https://github.com/DeterMination-Wind/Xenon).

## Highlights

- **Real Release & `mod.(h)json` Verification**: Inspects the newest non-draft GitHub release (including pre-releases) and extracts `mod.hjson` / `mod.json` directly from `.jar` / `.zip` release assets (via HTTP Range requests) with raw tag/branch fallback.
- **Strict Version Compatibility**: Separates engine loadability (`engineLoadable`) from genuine current-version compatibility (`latestCompatible` / `prereleaseCompatible`), eliminating false "latest-compatible" flags on stale v7 or early v8 mods.
- **Rolling Daily Snapshots**: Maintains a 90-day rolling history (`state/download-history.json`) to compute 7d/28d download & star velocity normalized against release frequency (`downloadsPerRelease28d`).
- **Zero External Dependencies**: Pure Node.js 22 ESM, updated daily via GitHub Actions (`.github/workflows/daily-index.yml`).

## Output Files

- `data/index-full.json` — Primary mod metadata, strict compatibility tiers, and momentum metrics.
- `data/versions.json` — Official `Anuken/Mindustry` stable releases.
- `state/repo-created.json` — Repository creation timestamps.
- `state/heat-commit-stats.json` — 13-week commit activity arrays.
- `state/download-history.json` — 90-day rolling daily download and star snapshots.
