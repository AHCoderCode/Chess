import { Chess, type Move, type Square } from 'chess.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const TIME_CONTROLS = [
  { id: 'untimed', label: 'Untimed', minutes: 0, increment: 0, category: 'Casual' },
  { id: '1+0', label: '1 + 0', minutes: 1, increment: 0, category: 'Bullet' },
  { id: '1+1', label: '1 + 1', minutes: 1, increment: 1, category: 'Bullet' },
  { id: '3+0', label: '3 + 0', minutes: 3, increment: 0, category: 'Blitz' },
  { id: '3+2', label: '3 + 2', minutes: 3, increment: 2, category: 'Blitz' },
  { id: '5+0', label: '5 + 0', minutes: 5, increment: 0, category: 'Blitz' },
  { id: '5+3', label: '5 + 3', minutes: 5, increment: 3, category: 'Blitz' },
  { id: '10+0', label: '10 + 0', minutes: 10, increment: 0, category: 'Rapid' },
  { id: '10+5', label: '10 + 5', minutes: 10, increment: 5, category: 'Rapid' },
  { id: '15+10', label: '15 + 10', minutes: 15, increment: 10, category: 'Classical' },
] as const;

export type TimeControlId = (typeof TIME_CONTROLS)[number]['id'];
export type GameResult = { winner: 'White' | 'Black' | null; reason: string };
export type CapturedPiece = { color: 'w' | 'b'; type: string };

export function cloneChess(source: Chess): Chess {
  const clone = new Chess();
  const pgn = source.pgn();
  if (pgn.trim()) clone.loadPgn(pgn);
  else clone.load(source.fen());
  return clone;
}

export function positionKey(chess: Chess): string {
  return chess.fen().split(' ').slice(0, 4).join(' ');
}

export function countCurrentPosition(chess: Chess): number {
  const replay = new Chess();
  const target = positionKey(chess);
  let count = positionKey(replay) === target ? 1 : 0;
  for (const san of chess.history()) {
    replay.move(san);
    if (positionKey(replay) === target) count += 1;
  }
  return count;
}

export function getAutomaticResult(chess: Chess): GameResult | null {
  if (chess.isCheckmate()) {
    return { winner: chess.turn() === 'w' ? 'Black' : 'White', reason: 'Checkmate' };
  }
  if (chess.isStalemate()) return { winner: null, reason: 'Stalemate' };
  if (chess.isInsufficientMaterial()) return { winner: null, reason: 'Insufficient material' };
  const halfmoveClock = Number(chess.fen().split(' ')[4] ?? 0);
  if (halfmoveClock >= 150) return { winner: null, reason: 'Seventy-five-move rule' };
  if (countCurrentPosition(chess) >= 5) return { winner: null, reason: 'Fivefold repetition' };
  return null;
}

export function canClaimDraw(chess: Chess): boolean {
  const halfmoveClock = Number(chess.fen().split(' ')[4] ?? 0);
  return chess.isThreefoldRepetition() || halfmoveClock >= 100;
}

export function legalMovesFrom(chess: Chess, square: Square): Move[] {
  return chess.moves({ square, verbose: true });
}

export function getCapturedPieces(chess: Chess): CapturedPiece[] {
  return chess.history({ verbose: true }).flatMap((move) =>
    move.captured ? [{ color: (move.color === 'w' ? 'b' : 'w') as 'w' | 'b', type: move.captured }] : [],
  );
}

export function replayToPly(pgn: string, ply: number): Chess {
  const replay = new Chess();
  if (!pgn.trim() || ply <= 0) return replay;
  const source = new Chess();
  source.loadPgn(pgn);
  const sans = source.history().slice(0, ply);
  for (const san of sans) replay.move(san);
  return replay;
}

export function formatClock(milliseconds: number): string {
  const safe = Math.max(0, milliseconds);
  const minutes = Math.floor(safe / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1_000);
  const tenths = Math.floor((safe % 1_000) / 100);
  if (minutes === 0 && safe < 10_000) return `${seconds}.${tenths}`;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function pgnWithHeaders(chess: Chess, white: string, black: string, timeControl: string, finalResult?: GameResult | null): string {
  const exported = cloneChess(chess);
  exported.header('Event', 'Chess — Casual Match');
  exported.header('Site', 'chess-original.vercel.app');
  exported.header('White', white || 'White');
  exported.header('Black', black || 'Black');
  exported.header('TimeControl', timeControl === 'untimed' ? '-' : timeControl.replace('+', '/'));
  const result = finalResult ?? getAutomaticResult(chess);
  if (result) exported.header('Result', result.winner === 'White' ? '1-0' : result.winner === 'Black' ? '0-1' : '1/2-1/2');
  return exported.pgn({ maxWidth: 80 });
}
