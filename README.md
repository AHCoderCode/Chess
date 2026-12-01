# Chess — The Human Game

A polished human-versus-human chess application. Play pass-and-play on one device, create a private online room, or use Quick Match to find another signed-in player.

## Features

- Full chess rules and legal move generation powered by `chess.js`, including castling, en passant, promotion, check/checkmate, stalemate, draw rules and PGN.
- Smooth board-piece movement animations for local and remotely synchronized moves.
- Same-device two-player Pass & Play mode with player names, configurable clocks and increments, optional automatic board rotation after each turn, a private handoff screen, draw claims, resignation and PGN export.
- Online Chess profiles, email/password sign-in, private room codes, invite links, Quick Match, realtime board updates and server-authoritative move validation.
- Server-side online clock enforcement, move persistence, duplicate/stale version protection, draw offers and resignation.
- Responsive desktop/mobile layout with persistent Board / Moves / Actions shortcuts, clearer play-mode navigation, board themes, PWA shell and offline-capable local play.

## Run locally

```bash
npm install
npm run dev
```

Run verification:

```bash
npm test
npm run build
```

## Backend

The online backend is implemented by the Supabase Edge Function at `supabase/functions/chess-api/index.ts`. It verifies Supabase Auth sessions, checks player membership, validates each submitted move with `chess.js`, and commits moves with the version-checked `chess_commit_move` database function.

Chess profile and game records use the separate `chess_accounts`, `chess_games`, `chess_moves`, and `chess_matchmaking_queue` tables with row-level security. The browser uses only a publishable Supabase key; service-role credentials stay inside the Edge Function.

The Chess profile data and browser auth storage key are separate from Vexel's app data. The underlying Supabase Auth project is shared because the existing Supabase project is being reused.

## Fair-play and scope

There are no computer opponents. Online rooms and Quick Match are human-versus-human. The server validates online moves and clocks; clients cannot submit arbitrary FENs or results. The current project does not implement ranked rating changes, spectators, or Stockfish analysis. No engine-generated evaluations or grades are fabricated.

## Deployment

The app is connected to the existing Vercel project and its production domain, `https://chess-original.vercel.app/`. Feature branches create preview deployments; the production branch is `main`.
