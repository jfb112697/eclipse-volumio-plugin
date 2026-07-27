# Eclipse Broker — Volumio Plugin

A Volumio `music_service` plugin that brokers [Eclipse Music addons](https://eclipsemusic.app/docs)
into Volumio. Give the plugin an Eclipse addon URL and the addon appears as a
Volumio music source: search it from Volumio's search bar, browse albums,
artists and playlists, and play tracks through the addon's stream endpoint.

## How it works

```
Volumio UI ──► eclipse_broker plugin ──► Eclipse addon (HTTP/JSON)
                    │
                    ▼
                 MPD (playback of the resolved stream URL)
```

- **Search** — Volumio's search calls the addon's `GET /search?q=...` and maps
  tracks/albums/artists/playlists into native Volumio results.
- **Browsing** — albums, artists and playlists from search results open via
  the addon's `/album`, `/artist` and `/playlist` detail endpoints.
- **Playback** — when a track plays, the plugin resolves a fresh stream URL
  via the addon's stream endpoint (URLs often expire, so resolution happens
  at play time) and plays it through MPD. Tracks that carry a direct
  `streamURL` skip the round-trip.
- **Endpoint fallback** — the documented endpoints are `GET /stream/{id}`,
  `/album/{id}`, ...; some addons (e.g. `api.eclipsemusic.app`) mount them as
  `/stream?trackId=..`, `/album?id=..`. The plugin tries the path style first
  and falls back on 404, remembering whichever style works.

## Install on Volumio

1. Copy this folder to your Volumio device, e.g.:
   `scp -r eclipse-volumio-plugin volumio@volumio.local:~/eclipse_broker`
2. On the device, install the plugin:
   ```
   cd ~/eclipse_broker
   volumio plugin install
   ```
3. Enable it under **Settings → Plugins → Installed Plugins**.
4. Open the plugin's **Settings**, paste your Eclipse addon URL (the base URL
   or the full `/manifest.json` URL — both work), and **Save**.
5. The addon appears in **Browse** under its own name. Use **Search** and
   select the source to find music.

A public addon for development/testing:
`https://api.eclipsemusic.app/addon/kfoz9oamcll1/music`

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| Addon URL | *(empty)* | Base URL of the Eclipse addon, or its `/manifest.json` URL. Clear to disable the source. |
| Stream quality | Lossless | Quality requested when resolving stream URLs; ignored by addons that don't support it. |

## Development

`lib/addon-client.js` is a zero-dependency client for the Eclipse addon API
(HTTP, endpoint-style fallback, response normalization). It can be smoke
tested against a live addon without Volumio:

```
npm install
npm test                                     # uses the public dev addon
node test/smoke.js https://your-addon/music  # or your own addon
```

Plugin files:

- `index.js` — Volumio controller (browse, search, explodeUri, playback via MPD)
- `lib/addon-client.js` — Eclipse addon API client
- `UIConfig.json` / `config.json` — settings page and defaults
- `package.json` — plugin metadata (`volumio_info`)

## Notes / limitations

- Eclipse addons are search-driven; there is no catalog listing endpoint, so
  the source's root page is informational and discovery happens through
  Volumio Search.
- Track metadata is cached in memory for `explodeUri`; after a restart a
  queued track still plays (the URI carries the track id) but may show
  minimal metadata until the next search/browse.
- Tested against the addon API only so far — first on-device run should
  verify playback, prefetch/gapless and seek behaviour.
