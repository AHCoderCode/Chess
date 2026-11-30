# Chess

A human-versus-human chess application. Play pass-and-play on one device or create a private peer-to-peer room and invite one friend.

## Run locally

```bash
npm install
npm run dev
```

Build and test:

```bash
npm test
npm run build
```

## Current functionality

- Standard chess rules and legal moves are handled by `chess.js`.
- Pass-and-play supports player names, untimed games and clock presets with increments, turn enforcement, automatic board rotation, an optional pass-device cue, promotion selection, captures, check/checkmate, draw claims, resignation, local autosave/recovery, move review and PGN export.
- Online private rooms use PeerJS/WebRTC data channels. The host browser validates incoming moves using the same rules library; the room supports one invited opponent and untimed casual play.
- The PWA manifest, SVG app icon, browser install prompt (where supported), and network-first service worker provide an installable app shell and offline shell fallback. Online matches still require connectivity.

## Device support

The layout includes desktop, tablet, and narrow-phone breakpoints. Touch selection and drag movement are supported by the same board; the PWA manifest and service worker support installation and a cached application shell on compatible browsers. On iOS, use the browser's Add to Home Screen action when an automatic install prompt is not available.

## Important online limitations

The repository did not contain a backend, database, authentication provider, or server credentials. The current online mode is therefore a peer-hosted casual room, not a server-authoritative competitive platform. The host browser is the authority for validating moves, which is not tamper-proof against a modified host client. It does not provide global matchmaking, persistent online accounts, server-authoritative clocks, ratings, leaderboards, spectator hosting, or cloud match history. The public PeerJS signaling service is an external dependency and direct WebRTC connectivity can be restricted by some networks. Do not use this implementation for ranked or prize-based play.

No computer opponent is included. Post-game move review is available, but Stockfish evaluation and engine-generated move grades are not included; the interface does not fabricate analysis.

## Deployment

The project is configured for the existing Vercel project with Vite output in `dist`. The intended production domain is `https://chess-original.vercel.app/`. Pushes to the connected production branch deploy to the existing Vercel project; feature branches can create preview deployments.