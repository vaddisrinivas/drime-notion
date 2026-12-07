# Demo video

Rendered with framecraft (HTML scenes -> Playwright -> ffmpeg + TTS). Paths in `scenes.json` resolve relative to the **current working directory**, so render from the repo root:

```sh
cd <repo-root>
uv run --project <path-to-framecraft> python <path-to-framecraft>/framecraft.py render demo/scenes.json --auto-duration
```

Note: framecraft silently skips a `custom_html` path that does not exist, so running from another directory renders blank scenes.
