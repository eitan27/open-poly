# Geometry engine benchmark

Times how long the geometry engine (OCCT, through replicad) takes to build each
part document, how much memory it needs, and what it built. Use it to tell
whether an engine upgrade made things faster or slower, and whether it changed
the geometry.

## Run it

1. Start the dev server: `npm run dev`.
2. Put your models in `bench/models/`: use the Documents dialog to export a
   folder as a `.zip` (or use any `.openpoly.json`). To use a file somewhere
   else, pass `--models <file>`. Loose `.openpoly.json` files are read together,
   so an assembly among them finds its parts.
3. Run `npm run bench -- --label <name>`. It writes
   `bench/results/<date>-<name>.json`.

Git ignores `bench/models/` and `bench/results/`, so your models and results
stay on your machine.

## Options

| Option                 | What it does                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--label <name>`       | Names the results file. Use the engine version, e.g. `replicad-1.2`.                                                              |
| `--in "<text>,<text>"` | Builds only the parts used by an assembly whose name contains one of these, e.g. `--in "feeder v2,feeder v3"`.                    |
| `--only <text>`        | Builds only the parts whose name contains this.                                                                                   |
| `--all`                | Builds every part in the export. By default it builds only the parts some assembly uses, or every part when there is no assembly. |
| `--runs <n>`           | How many times to build each part. Default 5. It reports the median.                                                              |
| `--models <file>`      | Reads this export instead of `bench/models/`.                                                                                     |
| `--out <file>`         | Writes the results here instead.                                                                                                  |

## Compare two runs

```
npm run bench -- --compare bench/results/A.json bench/results/B.json
```

For each part, it prints the build time and memory, A → B, and the totals. It
then lists the parts whose geometry changed: number of faces, volume, overall
size, features that fail in one run only, or a large change in the number of
triangles. Parts that are in one run only, or failed in either, are listed and
counted: they aren't part of the totals.

## Upgrading the engine

1. On the current engine, run `npm run bench -- --in "..." --label before`.
2. Upgrade `replicad` / `replicad-opencascadejs`, then restart the dev server.
3. Run the same command with `--label after`, then `--compare` the two files.

## What it measures

- **Each build starts from scratch.** Each one runs in a new worker, like a
  part in a shared assembly on a device that never built it. The engine's
  start-up is timed separately (`startupMs`) and doesn't count toward the part.
- **Time:**
  - `wallMs` is the whole build as the page sees it.
  - `buildMs` is the time spent building the features. `slowest` lists the
    five slowest.
  - `meshMs` is the time spent turning the result into triangles.
- **Memory:** `heapBytes` is the engine's memory after the build, which is also
  its peak, since the engine never gives memory back. For comparison, a phone
  tab gets about 1.5 GB.
- **Geometry:** for each body, it records the faces, triangles, volume and
  bounding box. Volume and size are measured on the triangles, so a change of
  under 0.5% (or 0.01 mm) is ignored.

Times depend on the machine and on what else it is doing. Only compare runs
from the same machine, with the machine otherwise idle. Each results file
records the CPU and the engine versions, and the compare warns when the CPUs
differ.
