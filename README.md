# Puka Puka Coach

Best-move guide for the *Puka Puka Fight* minigame: it reads your mirrored phone screen and grades your moves.

## Run
Serve the folder on localhost (window capture needs localhost or HTTPS):

```bash
python -m http.server 8765
```

Then open http://localhost:8765. If you don't have Python, `npx serve -l 8765` does the same.

## Use
- **Board**: it only changes from what's read on screen; pieces can't be moved by hand. Board size can be 4×3, 4×4 or custom.
- **Custom layout** (✏️ under the board): pauses screen reading so you can set up the board yourself (place or move pieces, recruits, side to move) and see the best moves. **Cancel** goes back to the screen and replaces the board with what's detected.
- **Screen feed**: click Share screen and pick the AirServer window. The board is found and tracked automatically, even when the camera zooms. Pieces are read from the coloured tile markings and the recruit icons, with no training. Moves are followed and graded. If the app loses track, it re-reads the position from the screen; new games and stages are noticed automatically.

## Files
- `engine.js`: rules and alpha-beta search (runs in a Web Worker)
- `vision.js`: window capture, homography and tile classifier
- `app.js`: UI, move grading
