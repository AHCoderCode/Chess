import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { canClaimDraw, countCurrentPosition, getAutomaticResult, legalMovesFrom } from '../src/chess';

describe('chess rules engine integration', () => {
  it('rejects an illegal move and lists only legal destinations', () => {
    const game = new Chess();
    expect(() => game.move({ from: 'e2', to: 'e5' })).toThrow();
    expect(legalMovesFrom(game, 'e2').map((move) => move.to).sort()).toEqual(['e3', 'e4']);
  });

  it('supports kingside castling', () => {
    const game = new Chess('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    const move = game.move({ from: 'e1', to: 'g1' });
    expect(move.san).toBe('O-O');
    expect(game.get('f1')?.type).toBe('r');
    expect(game.get('g1')?.type).toBe('k');
  });

  it('supports en passant and removes the captured pawn', () => {
    const game = new Chess('rnbqkbnr/1pp1pppp/p7/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3');
    const move = game.move({ from: 'e5', to: 'd6' });
    expect(move.flags).toContain('e');
    expect(game.get('d5')).toBeUndefined();
    expect(game.get('d6')?.type).toBe('p');
  });

  it('supports all promotion piece choices through the rules engine', () => {
    for (const promotion of ['q', 'r', 'b', 'n'] as const) {
      const game = new Chess('7k/P7/8/8/8/8/8/7K w - - 0 1');
      game.move({ from: 'a7', to: 'a8', promotion });
      expect(game.get('a8')?.type).toBe(promotion);
    }
  });

  it('detects checkmate', () => {
    const game = new Chess();
    for (const move of ['f3', 'e5', 'g4', 'Qh4#']) game.move(move);
    expect(getAutomaticResult(game)).toEqual({ winner: 'Black', reason: 'Checkmate' });
  });

  it('detects stalemate and insufficient material', () => {
    const stalemate = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
    expect(getAutomaticResult(stalemate)?.reason).toBe('Stalemate');
    const material = new Chess('7k/8/8/8/8/8/8/7K w - - 0 1');
    expect(getAutomaticResult(material)?.reason).toBe('Insufficient material');
  });

  it('recognizes a threefold draw claim', () => {
    const game = new Chess();
    for (const move of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']) game.move(move);
    expect(countCurrentPosition(game)).toBe(3);
    expect(canClaimDraw(game)).toBe(true);
  });

  it('recognizes the fifty-move draw claim', () => {
    const game = new Chess('7k/8/8/8/8/8/4K3/8 w - - 100 51');
    expect(canClaimDraw(game)).toBe(true);
  });
});
