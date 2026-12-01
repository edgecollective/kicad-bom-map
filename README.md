# kicad-bom-map

A static web page that reads a KiCad board file (`.kicad_pcb`) or the Gerbers made from it, and shows the board next to a clickable bill of materials. Click a BOM line and its parts light up on the board. Click a part on the board and its BOM line lights up. Press `/` and type `R1` to jump to R1.

There's no server and no build step to use it. Open `index.html` from disk or host it on any static host (GitHub Pages works). Files you load stay in the browser.

## Using it

1. Open `index.html`.
2. Drop in the `.kicad_pcb` (simplest: it has everything), a gerber `.zip`, a whole project folder, or individual files. Zips and nested folders are fine. If the drop holds several boards or several revisions of one board (say `fab/v0.4/` and `fab/v0.6/`), you get to pick one.
3. With Gerbers alone you get references but no values. Add the `.kicad_pcb`, the position file (`*-pos.csv`) or a BOM `.csv` for values, footprints and descriptions, either together with the Gerbers or afterwards.

| Action | How |
| --- | --- |
| Find a part | `/`, `Ctrl+K` or `Ctrl+F`, then type a reference (`R1`), value (`10k`) or footprint (`0805`). Matches light up as you type; `Enter` zooms to the part. |
| Select from the BOM | Click a line to highlight every part on it. Click a reference chip to highlight just that part. Double-click to zoom. |
| Select on the board | Click a part. `Shift`-click adds more parts to the selection. Hovering shows the reference and value. |
| Step through the BOM | `↓` / `↑` (or `J` / `K`), which works well while placing parts |
| Zoom / pan | Scroll wheel or pinch to zoom, drag to pan. `+`, `−`, `F` (fit), `Z` (zoom to selection). |
| Layers | The layer panel turns traces, copper fills, vias, pads, silkscreen, holes, outline, fab, courtyard, inner layers and the other side's copper on and off. `T` toggles traces; `S` toggles silkscreen. |
| Front / back | The `Front`/`Back` buttons, or `B`. The back is shown mirrored, as if you flipped the board over. Selecting a part that's only on the other side flips the view automatically. |
| Link to a part | Boards always open zoomed out with nothing selected. In a page saved with **Save HTML**, add `#U3` to its address to open it with U3 selected and zoomed in. |
| Standalone page | **Save HTML** downloads a single file with this board built in. It opens with no other files, so you can email it or keep it with the design. |
| Recent boards | Every board you open is remembered in this browser (IndexedDB, compressed), including any CSVs you added. **Open…** shows the list. Reopen with one click, or forget one or all of them. Each web address has its own list, so `file://`, `localhost` and the hosted site don't share it. |
| Shortcut bar | A strip under the board lists the main keys. Close it with ×; bring it back from the keyboard button (top right). |

## What it reads

- **`.kicad_pcb`** (KiCad 5 to 10): on its own it's enough. Pads, tracks, vias, filled zones, outline, silkscreen, fab and courtyard layers, drills, and every footprint's reference, value, footprint, side, DNP / "exclude from BOM" flags and fields (Description, MPN…). Text is drawn with a regular font rather than KiCad's stroke font. Add the `.kicad_pro` if your silkscreen uses text variables such as `${VERSION}`. If Gerbers are dropped too, they are drawn (they're exactly what the fab sees) and the `.kicad_pcb` supplies the part data.
- **Copper, silkscreen, Edge.Cuts, drill**: draw the board. Files are identified by their `%TF.FileFunction` attribute, by KiCad layer names (`F_Cu`, `B_Silkscreen`, `In1_Cu`…), or by Protel extensions (`.gtl`, `.gbo`, `.gm1`…).
- **Parts**: KiCad tags every pad in the copper Gerbers with its reference and pin (`%TO.P,R1,2*%`) when *Include netlist attributes* is checked in the Plot dialog. It's on by default. So the gerber zip on its own is enough to list and locate every part. Values aren't in the copper layers, though.
- **Values and footprints**: from any of
  - the position file: *File → Fabrication Outputs → Component Placement*, CSV or ASCII, mm or inches. The page lines its coordinates up with the pads automatically, so the "use drill/place file origin" setting doesn't matter.
  - a BOM CSV with a `Reference`/`Refs`/`Designator` column. Extra columns such as Description or MPN are shown too, and a `DNP` column is respected.
  - the Gerber X3 component files (`*-top-pos.gbr`, `*-bottom-pos.gbr`, *Component Placement → Gerber*), which also supply part outlines.
- **Courtyard and fab layers**, if you include them, give part outlines and an optional assembly view.

The parser covers RS-274X and X2: standard and macro apertures (including KiCad's `RoundRect` and `FreePoly`), regions, single- and multi-quadrant arcs, clear polarity and step-and-repeat. It also handles Excellon drills, including slots, and Gerber-format drill files. Gerbers from other EDA tools draw fine, but parts are only found if those tools write X2 pad attributes or you supply a position file.

## Developing

Source lives in `src/`. Open `src/index.html` directly while editing: it loads the separate CSS and JS files, so no build is needed. When you're done, bundle everything into the single-file `index.html`:

```sh
python3 build.py
node tests/parser.test.js
```

| File | Role |
| --- | --- |
| `src/js/gerber.js` | RS-274X/X2 parser: produces flashes, round-capped polylines and polygons, each with its attributes |
| `src/js/excellon.js` | Excellon drill parser |
| `src/js/kicadpcb.js` | `.kicad_pcb` reader: S-expressions to the same geometry as the Gerber parser, plus footprint data |
| `src/js/store.js` | Remembered boards (IndexedDB) |
| `src/js/board.js` | File classification, grouping into boards (per project, per folder for multiple revisions), components from pad attributes / `.kicad_pcb` / CSVs, BOM grouping |
| `src/js/viewer.js` | Canvas renderer (Path2D per layer), pan/zoom/pick, highlights |
| `src/js/app.js` | UI: loading, BOM list, search palette, layers, Save HTML |
| `src/js/zip.js` | ZIP reading via the browser's native `DecompressionStream` (no libraries) |

There are no runtime dependencies. You need a browser from 2023 or later (it uses `DecompressionStream`).
