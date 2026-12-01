import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, FormEvent } from 'react';
import { Chess, type Color, type Piece, type PieceSymbol, type Square } from 'chess.js';
import type { User } from '@supabase/supabase-js';
import { TIME_CONTROLS, canClaimDraw, cloneChess, formatClock, getAutomaticResult, getCapturedPieces, legalMovesFrom, pgnWithHeaders, type GameResult, type TimeControlId } from './chess';
import { chessApi, supabase } from './supabase';

type Screen = 'home' | 'setup' | 'game';
type Profile = { user_id: string; username: string; display_name: string; rating: number; games_played: number; wins: number; losses: number; draws: number };
type OnlineGame = {
  id: string; room_code: string; white_user: string; black_user: string | null; status: string;
  current_fen: string; pgn: string; side_to_move: 'w' | 'b'; base_time_ms: number; increment_ms: number;
  white_remaining_ms: number; black_remaining_ms: number; clock_started_at: string | null; version: number;
  result: string | null; result_reason: string | null; draw_offered_by: string | null;
  white_profile?: { username?: string; display_name?: string } | null;
  black_profile?: { username?: string; display_name?: string } | null;
};
type MovingPiece = { from: Square; to: Square; piece: Piece; active: boolean; token: number };
type Promotion = { from: Square; to: Square; color: Color };
const GLYPH: Record<Color, Record<PieceSymbol, string>> = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};
const PIECE_NAME: Record<PieceSymbol, string> = { k: 'King', q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight', p: 'Pawn' };
const DEFAULT_TIME: TimeControlId = '10+0';
const nameOf = (profile: OnlineGame['white_profile'], fallback: string) => profile?.display_name || profile?.username || fallback;
const outcomeOf = (row: OnlineGame): GameResult | null => !row.result ? null : ({ winner: row.result === '1-0' ? 'White' : row.result === '0-1' ? 'Black' : null, reason: row.result_reason || 'Game complete' });
const gridOf = (square: Square, flipped: boolean) => {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]);
  return flipped ? { x: 7 - file, y: rank - 1 } : { x: file, y: 8 - rank };
};

export default function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [mode, setMode] = useState<'local' | 'online'>('local');
  const [game, setGame] = useState(() => new Chess());
  const gameRef = useRef(game);
  const updateGame = useCallback((next: Chess) => { gameRef.current = next; setGame(next); }, []);

  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [authMessage, setAuthMessage] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [needsUsername, setNeedsUsername] = useState(false);

  const [whiteName, setWhiteName] = useState('Player 1');
  const [blackName, setBlackName] = useState('Player 2');
  const [timeControl, setTimeControl] = useState<TimeControlId>(DEFAULT_TIME);
  const selectedTime = TIME_CONTROLS.find((item) => item.id === timeControl) ?? TIME_CONTROLS[7];
  const [clocks, setClocks] = useState({ w: 600_000, b: 600_000 });
  const [clockPulse, setClockPulse] = useState(Date.now());
  const [result, setResult] = useState<GameResult | null>(null);
  const [selected, setSelected] = useState<Square | null>(null);
  const [promotion, setPromotion] = useState<Promotion | null>(null);
  const [flipped, setFlipped] = useState(false);
  const [autoRotate, setAutoRotate] = useState(true);
  const [showPassScreen, setShowPassScreen] = useState(true);
  const [handoffPlayer, setHandoffPlayer] = useState('');
  const [handoffVisible, setHandoffVisible] = useState(false);
  const handoffTimer = useRef<number | null>(null);
  const [theme, setTheme] = useState<'obsidian' | 'ivory' | 'forest' | 'royal'>('obsidian');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [moving, setMoving] = useState<MovingPiece | null>(null);
  const animationToken = useRef(0);
  const animationTimer = useRef<number | null>(null);

  const [onlineGame, setOnlineGame] = useState<OnlineGame | null>(null);
  const [onlineStatus, setOnlineStatus] = useState('Offline');
  const [roomInput, setRoomInput] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [onlineBusy, setOnlineBusy] = useState(false);
  const [quickWaiting, setQuickWaiting] = useState(false);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const timeoutBusy = useRef(false);

  const active = game.turn();
  const history = game.history({ verbose: true });
  const moves = selected ? legalMovesFrom(game, selected) : [];
  const targets = new Map<Square, typeof moves[number]>(moves.map((move) => [move.to, move]));
  const lastMove = history[history.length - 1];
  const checkedSquare = useMemo(() => {
    if (!game.isCheck()) return null;
    const board = game.board();
    for (let row = 0; row < 8; row += 1) for (let col = 0; col < 8; col += 1) {
      const piece = board[row][col];
      if (piece?.type === 'k' && piece.color === game.turn()) return ('abcdefgh'[col] + String(8 - row)) as Square;
    }
    return null;
  }, [game]);
  const captured = getCapturedPieces(game);
  const isOnline = mode === 'online';
  const gameEnded = Boolean(result || onlineGame?.status === 'completed');
  const time = isOnline && onlineGame
    ? (() => {
      if (!onlineGame.base_time_ms || !onlineGame.clock_started_at || onlineGame.status !== 'active') return { w: onlineGame.white_remaining_ms, b: onlineGame.black_remaining_ms };
      const elapsed = Math.max(0, clockPulse - new Date(onlineGame.clock_started_at).getTime());
      return { w: Math.max(0, onlineGame.white_remaining_ms - (active === 'w' ? elapsed : 0)), b: Math.max(0, onlineGame.black_remaining_ms - (active === 'b' ? elapsed : 0)) };
    })()
    : clocks;
  const timed = isOnline ? Boolean(onlineGame?.base_time_ms) : selectedTime.minutes > 0;
  const whiteLabel = isOnline ? nameOf(onlineGame?.white_profile ?? null, 'White') : whiteName;
  const blackLabel = isOnline ? nameOf(onlineGame?.black_profile ?? null, onlineGame?.black_user ? 'Black' : 'Waiting…') : blackName;

  const topColor: Color = flipped ? 'w' : 'b';
  const bottomColor: Color = flipped ? 'b' : 'w';
  const playerName = (color: Color) => color === 'w' ? whiteLabel : blackLabel;
  const playerTag = (color: Color) => isOnline
    ? (color === 'w' ? (onlineGame?.white_user === user?.id ? 'YOU · WHITE' : 'WHITE') : (onlineGame?.black_user === user?.id ? 'YOU · BLACK' : 'BLACK'))
    : (color === 'w' ? 'WHITE PIECES' : 'BLACK PIECES');
  const isMyOnlineTurn = Boolean(onlineGame && user && onlineGame.status === 'active' && onlineGame.side_to_move === (onlineGame.white_user === user.id ? 'w' : 'b'));
  const opponentOfferedDraw = Boolean(onlineGame?.draw_offered_by && onlineGame.draw_offered_by !== user?.id);
  const boardFiles = flipped ? ['h','g','f','e','d','c','b','a'] : ['a','b','c','d','e','f','g','h'];
  const boardRanks = flipped ? [1,2,3,4,5,6,7,8] : [8,7,6,5,4,3,2,1];
  const moveRows = useMemo(() => {
    const rows: { n: number; w?: string; b?: string }[] = [];
    for (let i = 0; i < history.length; i += 2) rows.push({ n: i / 2 + 1, w: history[i]?.san, b: history[i + 1]?.san });
    return rows;
  }, [history.map((move) => move.san).join('|')]);

  useEffect(() => {
    let live = true;
    supabase.auth.getSession().then(({ data }) => { if (live) setUser(data.session?.user ?? null); }).catch(() => undefined);
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setUser(session?.user ?? null));
    return () => { live = false; data.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    let live = true;
    if (!user) { setProfile(null); setNeedsUsername(false); return; }
    chessApi<{ profile: Profile | null }>({ action: 'profile.get' })
      .then(({ profile: found }) => { if (live) { setProfile(found); setNeedsUsername(!found); } })
      .catch((error: Error) => { if (live) setAuthMessage(error.message); });
    return () => { live = false; };
  }, [user]);

  useEffect(() => {
    const room = new URLSearchParams(window.location.search).get('room');
    if (room) {
      setRoomInput(room.toUpperCase());
      setAuthMessage('Sign in to join your friend’s room.');
      if (!user) setAuthOpen(true);
    }
  }, [user]);

  useEffect(() => {
    if (!quickWaiting) return;
    const poll = window.setInterval(async () => {
      try {
        const response = await chessApi<{ status: string; game?: OnlineGame }>({ action: 'matchmaking.status' });
        if (response.status === 'matched' && response.game) { setQuickWaiting(false); await openOnlineGame(response.game); }
        else if (response.status === 'cancelled') { setQuickWaiting(false); setOnlineStatus('Matchmaking cancelled'); }
      } catch (error) { setQuickWaiting(false); setOnlineStatus(error instanceof Error ? error.message : 'Matchmaking error'); }
    }, 1800);
    return () => window.clearInterval(poll);
  }, [quickWaiting]);

  useEffect(() => {
    if (!isOnline || screen !== 'game' || gameEnded || !timed) return;
    const clockTimer = window.setInterval(() => setClockPulse(Date.now()), 250);
    return () => window.clearInterval(clockTimer);
  }, [isOnline, screen, gameEnded, timed]);

  useEffect(() => {
    if (screen !== 'game' || gameEnded || !timed || (mode === 'local' && handoffPlayer)) return;
    const tick = window.setInterval(() => {
      if (!isOnline) {
        setClocks((previous) => ({ ...previous, [active]: Math.max(0, previous[active] - 100) }));
      } else if (onlineGame && time[active] <= 0 && !timeoutBusy.current) {
        timeoutBusy.current = true;
        chessApi<{ game: OnlineGame }>({ action: 'game.timeout', game_id: onlineGame.id })
          .then(({ game: row }) => syncOnlineRow(row, false))
          .catch(() => undefined)
          .finally(() => { timeoutBusy.current = false; });
      }
    }, 100);
    return () => window.clearInterval(tick);
  }, [screen, gameEnded, timed, active, isOnline, onlineGame, time, mode, handoffPlayer]);

  useEffect(() => {
    if (isOnline || screen !== 'game' || gameEnded || !timed || handoffPlayer || clocks[active] > 0) return;
    const opponent = active === 'w' ? 'Black' : 'White';
    setResult(game.isInsufficientMaterial() ? { winner: null, reason: 'Time expired — insufficient mating material' } : { winner: opponent, reason: (active === 'w' ? 'White' : 'Black') + ' ran out of time' });
  }, [clocks, active, isOnline, screen, gameEnded, timed, game, handoffPlayer]);

  useEffect(() => () => {
    channelRef.current?.unsubscribe();
    if (animationTimer.current !== null) window.clearTimeout(animationTimer.current);
    if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
  }, []);

  function animateMove(from: Square, to: Square, piece: Piece | undefined) {
    if (!piece) return;
    const token = ++animationToken.current;
    if (animationTimer.current !== null) window.clearTimeout(animationTimer.current);
    setMoving({ from, to, piece, active: false, token });
    window.requestAnimationFrame(() => setMoving((item) => item?.token === token ? { ...item, active: true } : item));
    animationTimer.current = window.setTimeout(() => setMoving((item) => item?.token === token ? null : item), 300);
  }

  function syncOnlineRow(row: OnlineGame, animate = true) {
    const previous = gameRef.current;
    let next: Chess;
    try { next = new Chess(); if (row.pgn && row.pgn.trim()) next.loadPgn(row.pgn); else next.load(row.current_fen); } catch { return; }
    if (animate && next.history().length > previous.history().length) {
      const latest = next.history({ verbose: true }).at(-1);
      if (latest) animateMove(latest.from, latest.to, previous.get(latest.from));
    }
    updateGame(next);
    setOnlineGame(row);
    setResult(outcomeOf(row));
    setSelected(null);
    setPromotion(null);
    setClocks({ w: Number(row.white_remaining_ms), b: Number(row.black_remaining_ms) });
    setOnlineStatus(row.status === 'waiting' ? 'Waiting for your opponent' : row.status === 'active' ? 'Connected · server verified' : 'Game finished');
  }

  async function openOnlineGame(row: OnlineGame) {
    channelRef.current?.unsubscribe();
    if (handoffTimer.current !== null) { window.clearTimeout(handoffTimer.current); handoffTimer.current = null; }
    setHandoffPlayer(''); setHandoffVisible(false); setFlipped(false);
    setMode('online');
    setScreen('game');
    setInviteLink(window.location.origin + '/?room=' + row.room_code);
    syncOnlineRow(row, false);
    const channel = supabase.channel('chess-game-' + row.id)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chess_games', filter: 'id=eq.' + row.id }, async () => {
        try {
          const response = await chessApi<{ game: OnlineGame }>({ action: 'game.get', game_id: row.id });
          syncOnlineRow(response.game, true);
        } catch (error) { setOnlineStatus(error instanceof Error ? error.message : 'Reconnecting…'); }
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setOnlineStatus(row.status === 'active' ? 'Connected · server verified' : 'Waiting for your opponent');
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') setOnlineStatus('Reconnecting…');
      });
    channelRef.current = channel;
  }

  async function closeOnline() {
    channelRef.current?.unsubscribe();
    channelRef.current = null;
    if (handoffTimer.current !== null) { window.clearTimeout(handoffTimer.current); handoffTimer.current = null; }
    if (quickWaiting) { try { await chessApi({ action: 'matchmaking.cancel' }); } catch { /* Queue may already be removed. */ } }
    setQuickWaiting(false);
    setHandoffPlayer(''); setHandoffVisible(false);
    setOnlineGame(null);
    setInviteLink('');
    setOnlineStatus('Offline');
  }

  async function signInOrSignUp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true);
    setAuthMessage('');
    try {
      if (authMode === 'signup') {
        if (!/^[a-z0-9_]{3,20}$/i.test(username.trim())) throw new Error('Username: 3–20 letters, numbers or underscores.');
        const { data, error } = await supabase.auth.signUp({ email: email.trim(), password });
        if (error) throw error;
        if (!data.session || !data.user) {
          setAuthMessage('Account created. Verify your email, then sign in to finish Chess setup.');
          setAuthMode('login');
          return;
        }
        const response = await chessApi<{ profile: Profile }>({ action: 'profile.create', username: username.trim() });
        setProfile(response.profile); setUser(data.user); setNeedsUsername(false); setAuthOpen(false);
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) throw error;
        setUser(data.user);
        const response = await chessApi<{ profile: Profile | null }>({ action: 'profile.get' });
        setProfile(response.profile); setNeedsUsername(!response.profile);
        if (response.profile) setAuthOpen(false);
        else setAuthMessage('Choose a Chess username to finish your profile.');
      }
    } catch (error) { setAuthMessage(error instanceof Error ? error.message : 'Sign-in failed.'); }
    finally { setAuthBusy(false); }
  }

  async function createProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setAuthBusy(true); setAuthMessage('');
    try {
      const response = await chessApi<{ profile: Profile }>({ action: 'profile.create', username: username.trim() });
      setProfile(response.profile); setNeedsUsername(false); setAuthOpen(false);
    } catch (error) { setAuthMessage(error instanceof Error ? error.message : 'Profile could not be created.'); }
    finally { setAuthBusy(false); }
  }

  async function signOut() {
    await closeOnline(); await supabase.auth.signOut(); setUser(null); setProfile(null); setAuthOpen(false);
  }

  async function createRoom() {
    if (!profile) { setAuthOpen(true); return; }
    setOnlineBusy(true);
    try { const response = await chessApi<{ game: OnlineGame }>({ action: 'room.create', time_control: timeControl }); await openOnlineGame(response.game); }
    catch (error) { setOnlineStatus(error instanceof Error ? error.message : 'Could not create a room.'); }
    finally { setOnlineBusy(false); }
  }

  async function joinRoom() {
    if (!profile) { setAuthOpen(true); return; }
    if (!roomInput.trim()) { setOnlineStatus('Enter your friend’s six-character room code.'); return; }
    setOnlineBusy(true);
    try { const response = await chessApi<{ game: OnlineGame }>({ action: 'room.join', room_code: roomInput.trim() }); await openOnlineGame(response.game); }
    catch (error) { setOnlineStatus(error instanceof Error ? error.message : 'Could not join this room.'); }
    finally { setOnlineBusy(false); }
  }

  async function quickMatch() {
    if (!profile) { setAuthOpen(true); return; }
    setOnlineBusy(true);
    try {
      const response = await chessApi<{ status: string; game?: OnlineGame }>({ action: 'matchmaking.join', time_control: timeControl });
      if (response.status === 'matched' && response.game) await openOnlineGame(response.game);
      else { setQuickWaiting(true); setOnlineStatus('Searching for a human opponent…'); }
    } catch (error) { setOnlineStatus(error instanceof Error ? error.message : 'Quick Match unavailable.'); }
    finally { setOnlineBusy(false); }
  }

  async function startLocalGame() {
    await closeOnline(); setMode('local'); setResult(null); setClocks({ w: selectedTime.minutes * 60000, b: selectedTime.minutes * 60000 });
    setWhiteName(whiteName.trim() || 'White'); setBlackName(blackName.trim() || 'Black');
    if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
    setHandoffPlayer(''); setHandoffVisible(false);
    updateGame(new Chess()); setSelected(null); setPromotion(null); setFlipped(false); setScreen('game');
  }

  async function playMove(from: Square, to: Square, promote?: 'q' | 'r' | 'b' | 'n') {
    if (gameEnded || promotion || onlineBusy) return;
    const current = gameRef.current;
    const movingPiece = current.get(from);
    if (!movingPiece) return;
    if (isOnline) {
      if (!onlineGame || !isMyOnlineTurn) return;
      setOnlineBusy(true);
      try {
        const response = await chessApi<{ game: OnlineGame }>({ action: 'game.move', game_id: onlineGame.id, from, to, promotion: promote, idempotency_key: crypto.randomUUID() });
        syncOnlineRow(response.game, true);
      } catch (error) {
        setOnlineStatus(error instanceof Error ? error.message : 'The server rejected that move.');
        try { const response = await chessApi<{ game: OnlineGame }>({ action: 'game.get', game_id: onlineGame.id }); syncOnlineRow(response.game, false); } catch { /* Keep last verified position. */ }
      } finally { setOnlineBusy(false); }
      return;
    }
    const next = cloneChess(current);
    try { next.move({ from, to, ...(promote ? { promotion: promote } : {}) }); } catch { return; }
    animateMove(from, to, movingPiece);
    const mover = current.turn();
    updateGame(next); setSelected(null); setPromotion(null);
    if (selectedTime.increment) setClocks((old) => ({ ...old, [mover]: old[mover] + selectedTime.increment * 1000 }));
    const automatic = getAutomaticResult(next);
    if (automatic) {
      setResult(automatic);
      setHandoffPlayer(''); setHandoffVisible(false);
      return;
    }
    if (showPassScreen) {
      const nextPlayer = next.turn() === 'w' ? (whiteName.trim() || 'White') : (blackName.trim() || 'Black');
      setHandoffPlayer(nextPlayer);
      setHandoffVisible(false);
      if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
      handoffTimer.current = window.setTimeout(() => {
        if (autoRotate) setFlipped(next.turn() === 'b');
        setHandoffVisible(true);
        handoffTimer.current = null;
      }, 340);
    } else if (autoRotate) {
      if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
      handoffTimer.current = window.setTimeout(() => {
        setFlipped(next.turn() === 'b');
        handoffTimer.current = null;
      }, 320);
    }
  }

  function clickSquare(square: Square) {
    if (gameEnded || onlineBusy || promotion || handoffPlayer) return;
    if (isOnline && !isMyOnlineTurn) return;
    const piece = game.get(square);
    if (selected) {
      if (selected === square) { setSelected(null); return; }
      const choices = moves.filter((move) => move.to === square);
      if (choices.length > 1) { setPromotion({ from: selected, to: square, color: game.turn() }); return; }
      if (choices.length === 1) { void playMove(selected, square); return; }
    }
    if (piece?.color === game.turn()) setSelected(square);
    else setSelected(null);
  }

  function dropSquare(event: DragEvent<HTMLButtonElement>, square: Square) {
    event.preventDefault();
    if (gameEnded || onlineBusy || handoffPlayer || (isOnline && !isMyOnlineTurn)) return;
    const from = event.dataTransfer.getData('text/plain') as Square;
    if (!from || !/^[a-h][1-8]$/.test(from)) return;
    const choices = legalMovesFrom(game, from).filter((move) => move.to === square);
    if (choices.length > 1) setPromotion({ from, to: square, color: game.turn() });
    else if (choices.length === 1) void playMove(from, square);
  }

  function readyForNextTurn() {
    setHandoffVisible(false);
    setHandoffPlayer('');
  }

  function scrollToOnlineOptions() {
    setScreen('home');
    window.setTimeout(() => document.getElementById('online-mode')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
  }

  async function gameAction(action: string, extra: Record<string, unknown> = {}) {
    if (!onlineGame) return;
    setOnlineBusy(true);
    try {
      const response = await chessApi<{ game: OnlineGame }>({ action, game_id: onlineGame.id, ...extra });
      syncOnlineRow(response.game, false);
    } catch (error) { setOnlineStatus(error instanceof Error ? error.message : 'Action failed.'); }
    finally { setOnlineBusy(false); }
  }

  async function claimDraw() {
    if (isOnline) { await gameAction('game.claim_draw'); return; }
    if (canClaimDraw(game)) setResult({ winner: null, reason: game.isThreefoldRepetition() ? 'Draw claimed — threefold repetition' : 'Draw claimed — fifty-move rule' });
  }

  async function offerDraw() {
    if (isOnline) { await gameAction('game.draw_offer'); return; }
    if (window.confirm('Do both players agree to a draw?')) setResult({ winner: null, reason: 'Draw by agreement' });
  }

  async function resign() {
    const side = isOnline ? (onlineGame?.white_user === user?.id ? 'White' : 'Black') : (active === 'w' ? 'White' : 'Black');
    if (!window.confirm('Are you sure ' + side + ' resigns?')) return;
    if (isOnline) { await gameAction('game.resign'); return; }
    setResult({ winner: side === 'White' ? 'Black' : 'White', reason: side + ' resigned' });
  }

  function exportPgn() {
    const pgn = pgnWithHeaders(game, whiteLabel, blackLabel, timeControl, result);
    const blob = new Blob([pgn], { type: 'application/x-chess-pgn;charset=utf-8' });
    const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'chess-' + new Date().toISOString().slice(0, 10) + '.pgn'; anchor.click(); URL.revokeObjectURL(url);
  }

  async function backHome() {
    await closeOnline(); setScreen('home'); setMode('local'); setResult(null); setPromotion(null); setSelected(null); updateGame(new Chess());
  }

  async function copyInvite() {
    if (!inviteLink) return;
    try { await navigator.clipboard.writeText(inviteLink); setOnlineStatus('Invite link copied'); }
    catch { setOnlineStatus('Room code: ' + (onlineGame?.room_code ?? '')); }
  }

  function restartMatch() {
    if (isOnline) { void backHome(); return; }
    setHandoffPlayer(''); setHandoffVisible(false);
    setResult(null); setClocks({ w: selectedTime.minutes * 60000, b: selectedTime.minutes * 60000 }); setSelected(null); setFlipped(false); updateGame(new Chess());
  }

  const currentOutcome = result || (onlineGame ? outcomeOf(onlineGame) : null);

  return (
    <main className={'app-shell theme-' + theme}>
      <div className="ambient ambient-a" /><div className="ambient ambient-b" />
      <header className="topbar">
        <button className="brand" onClick={() => void backHome()} aria-label="Chess home"><span className="brand-mark">♞</span><span><b>CHESS<span>®</span></b><small>THE HUMAN GAME</small></span></button>
        <nav className="top-nav"><button className={screen === 'home' ? 'active' : ''} onClick={() => void backHome()}>Home</button><button onClick={() => setScreen('setup')}>Pass &amp; Play</button><button onClick={scrollToOnlineOptions}>Online</button></nav>
        <div className="top-right"><span className="profile-chip"><i className={user ? 'online-dot' : ''} />{profile ? '@' + profile.username : 'Guest'}</span><button className="account-button" onClick={() => { setAuthMessage(''); setAuthOpen(true); }}><span>{profile ? profile.username.slice(0,1).toUpperCase() : '◎'}</span>{profile ? 'Account' : 'Sign in'}</button><button className="settings-button" onClick={() => setSettingsOpen((open) => !open)} aria-label="Settings">◈</button></div>
      </header>

      {settingsOpen && <section className="settings-popover"><div><span>DISPLAY / SETTINGS</span><button onClick={() => setSettingsOpen(false)}>×</button></div><label>Board theme<select value={theme} onChange={(event) => setTheme(event.target.value as typeof theme)}><option value="obsidian">Obsidian &amp; jade</option><option value="ivory">Ivory &amp; graphite</option><option value="forest">Forest green</option><option value="royal">Royal blue</option></select></label>{profile && <button className="signout-button" onClick={() => void signOut()}>Sign out of Chess</button>}<p>Chess profiles and games use their own database tables.</p></section>}

      {screen === 'home' && <section className="home-view">
        <div className="hero">
          <div className="hero-copy"><div className="eyebrow"><i /> STRATEGY, IN MOTION <i /></div><h1>The art of<br /><em>the next move.</em></h1><p>A premium chess arena for two humans. Play across the table, invite a friend online, or find an opponent in Quick Match.</p><div className="hero-metrics"><div><b>02</b><small>HUMAN PLAYERS</small></div><span /><div><b>∞</b><small>WAYS TO PLAY</small></div><span /><div><b>00</b><small>BOTS</small></div></div></div>
          <div className="hero-art"><div className="orbit orbit-one" /><div className="orbit orbit-two" /><span className="hero-queen">♛</span><span className="hero-knight">♞</span><span className="hero-king">♚</span><div className="hero-art-caption"><b>PURE CHESS</b><small>NO MACHINES. JUST MINDS.</small></div></div>
        </div>
        <div className="arena-heading"><div><span className="eyebrow">CHOOSE YOUR ARENA</span><h2>One game. <em>Two ways in.</em></h2></div><span>NO BOTS · NO DISTRACTIONS</span></div>
        <div className="mode-grid">
          <article className="mode-card local-card"><div className="mode-card-top"><span>01 / ONE-PHONE MODE</span><b>♟</b></div><span className="mode-kicker">PASS THE PHONE AFTER EACH MOVE</span><h3>Two players.<br /><em>One phone.</em></h3><p>Take turns on the same board. It can rotate for each player and hide the position during handoff.</p><button className="primary-button" onClick={() => setScreen('setup')}>Set up Pass &amp; Play <b>↗</b></button><span className="mode-footnote">NO ACCOUNT NEEDED · LOCAL GAME</span><span className="watermark">♔</span></article>
          <article className="mode-card online-card" id="online-mode"><div className="mode-card-top"><span>02 / ONLINE MULTIPLAYER</span><b>⌁</b></div><span className="mode-kicker">PLAY A FRIEND OR FIND AN OPPONENT</span><h3>Meet at the board.<br /><em>From anywhere.</em></h3><p>Sign in with your Chess account, create a private room, or queue for a human opponent.</p><div className="online-tools"><label>TIME CONTROL<select value={timeControl} onChange={(event) => setTimeControl(event.target.value as TimeControlId)}>{TIME_CONTROLS.filter((item) => item.id !== 'untimed').map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label><button className="primary-button online-primary" disabled={onlineBusy} onClick={() => void createRoom()}>{onlineBusy ? 'Connecting…' : 'Create private room'} <b>↗</b></button><button className="secondary-button quick-match" disabled={onlineBusy} onClick={() => void quickMatch()}>⚡ Quick Match</button><div className="join-divider"><span /> OR JOIN A FRIEND <span /></div><div className="join-row"><input aria-label="Room code" placeholder="Six-character room code" maxLength={6} value={roomInput} onChange={(event) => setRoomInput(event.target.value.toUpperCase())} /><button onClick={() => void joinRoom()} disabled={onlineBusy}>Join</button></div>{onlineStatus !== 'Offline' && <small className="feedback">{onlineStatus}</small>}</div><span className="watermark online-watermark">♛</span></article>
        </div>
        <div className="home-footer-panels"><div className="trust-panel"><span>✦</span><div><b>A fair game, by design.</b><p>Online moves are checked on the Chess server. Local play stays on your device.</p></div></div><div className="identity-panel"><span className="identity-avatar">{profile ? profile.username.slice(0,1).toUpperCase() : '♙'}</span><div><small>YOUR CHESS ID</small><b>{profile ? '@' + profile.username : 'Your own Chess account'}</b><p>{profile ? profile.rating + ' rating · ' + profile.games_played + ' games' : 'Create a Chess profile to play online.'}</p></div>{!profile && <button onClick={() => { setAuthMode('signup'); setAuthOpen(true); }}>Create account ↗</button>}</div></div>
        <footer className="site-footer"><span>CHESS / 2026</span><span>BUILT FOR TWO HUMAN PLAYERS</span><span>NO ENGINE OPPONENTS</span></footer>
      </section>}

      {screen === 'setup' && <section className="setup-view"><button className="back-link" onClick={() => setScreen('home')}>← Back to arena</button><div className="setup-heading"><span className="eyebrow">LOCAL / PASS &amp; PLAY · ONE PHONE</span><h1>One phone.<br /><em>Two players.</em></h1><p>Choose names, a clock and how the device changes hands after each move.</p></div><div className="setup-panel"><div className="player-fields"><label>WHITE PLAYER<input value={whiteName} onChange={(event) => setWhiteName(event.target.value)} maxLength={24} /></label><b>VS</b><label>BLACK PLAYER<input value={blackName} onChange={(event) => setBlackName(event.target.value)} maxLength={24} /></label></div><div className="panel-rule" /><span className="field-kicker">SELECT TIME CONTROL</span><div className="time-grid">{TIME_CONTROLS.map((item) => <button key={item.id} className={timeControl === item.id ? 'chosen' : ''} onClick={() => setTimeControl(item.id)}><b>{item.id === 'untimed' ? '∞' : item.label}</b><small>{item.category}</small></button>)}</div><div className="pass-options"><div className="pass-options-heading"><span>PASS &amp; PLAY OPTIONS</span><small>CHANGE THESE ANYTIME DURING A GAME</small></div><label className="pass-option"><span className="pass-option-icon">⇄</span><span><b>Rotate the board each turn</b><small>Put the player whose turn it is at the bottom.</small></span><input type="checkbox" checked={autoRotate} onChange={(event) => setAutoRotate(event.target.checked)} /></label><label className="pass-option"><span className="pass-option-icon">◉</span><span><b>Show a handoff screen</b><small>Cover the board until the next player taps “I’m ready”.</small></span><input type="checkbox" checked={showPassScreen} onChange={(event) => setShowPassScreen(event.target.checked)} /></label></div><button className="primary-button setup-start" onClick={() => void startLocalGame()}>Start Pass &amp; Play <b>↗</b></button></div></section>}

      {screen === 'game' && <section className="game-view">
        <div className="game-title-row"><div><span className="eyebrow">{isOnline ? 'ONLINE ARENA / LIVE MATCH' : 'LOCAL MATCH / TWO PLAYERS'}</span><h1>{isOnline ? 'Your move matters.' : 'The board is yours.'}</h1></div><div><span className={'connection-tag ' + (isOnline ? 'connected' : '')}><i />{isOnline ? onlineStatus.toUpperCase() : 'ON THIS DEVICE'}</span><button className="secondary-button" onClick={() => void backHome()}>← Arena</button></div></div>
        {isOnline && onlineGame && <div className="room-banner"><div><small>PRIVATE ROOM</small><b>{onlineGame.room_code}</b><span>{onlineGame.status === 'waiting' ? 'Share the invite with one friend' : 'Moves sync live between both players'}</span></div><button className="secondary-button" onClick={() => void copyInvite()}>Copy invite link ↗</button></div>}
        {isOnline && onlineGame?.status === 'waiting' && <div className="waiting-banner"><i /> Waiting for your opponent to join…</div>}
        {isOnline && onlineGame?.status === 'active' && <div className="server-banner"><i /> Server-validated moves · Live position sync · No computer opponents</div>}
        <div className="game-layout"><div className="board-column" id="board-panel">
          <div className="player-strip"><div className={'player-piece ' + (topColor === 'w' ? 'light-avatar' : 'dark-avatar')}>{topColor === 'w' ? '♔' : '♚'}</div><div className="player-meta"><b>{playerName(topColor)}</b><small>{playerTag(topColor)}</small></div><div className={'clock ' + (active === topColor && !gameEnded ? 'clock-active' : '')}>{timed ? formatClock(time[topColor]) : '— : —'}</div></div>
          <div className="board-wrap"><div className="rank-rail">{boardRanks.map((rank) => <span key={rank}>{rank}</span>)}</div><div className="chessboard">
            {boardRanks.map((rank, row) => boardFiles.map((file, col) => {
              const square = (file + String(rank)) as Square;
              const piece = game.get(square);
              const isLight = (row + col) % 2 === 1;
              const isLast = lastMove && (lastMove.from === square || lastMove.to === square);
              const style = { '--square-index': row * 8 + col } as CSSProperties;
              const isMovingTarget = moving?.to === square;
              return <button key={square} type="button" role="gridcell" style={style} aria-label={square + (piece ? ' ' + (piece.color === 'w' ? 'white ' : 'black ') + PIECE_NAME[piece.type] : '')}
                className={'square ' + (isLight ? 'light-square' : 'dark-square') + (selected === square ? ' selected' : '') + (isLast ? ' last-move' : '') + (checkedSquare === square ? ' in-check' : '')}
                onClick={() => clickSquare(square)} draggable={Boolean(piece && piece.color === active && !gameEnded && !onlineBusy && (!isOnline || isMyOnlineTurn))}
                onDragStart={(event) => event.dataTransfer.setData('text/plain', square)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => dropSquare(event, square)}
                disabled={gameEnded || onlineBusy || (isOnline && !isMyOnlineTurn)}>
                {col === 0 && <span className="rank-label">{rank}</span>}{row === 7 && <span className="file-label">{file}</span>}
                {piece && <span className={'piece ' + (piece.color === 'w' ? 'white-piece' : 'black-piece') + (isMovingTarget ? ' piece-invisible' : '')}>{GLYPH[piece.color][piece.type]}</span>}
                {targets.has(square) && !piece && <span className="legal-dot" />}{targets.has(square) && piece && <span className="legal-capture" />}
              </button>;
            }))}
            {moving && (() => {
              const from = gridOf(moving.from, flipped); const to = gridOf(moving.to, flipped);
              const style = { '--from-x': from.x, '--from-y': from.y, '--to-x': to.x, '--to-y': to.y } as CSSProperties;
              return <div key={moving.token} className={'moving-piece ' + (moving.active ? 'travel' : '')} style={style}><span className={moving.piece.color === 'w' ? 'white-piece' : 'black-piece'}>{GLYPH[moving.piece.color][moving.piece.type]}</span></div>;
            })()}
            {handoffVisible && handoffPlayer && !gameEnded && <div className="handoff-overlay"><div className="handoff-card"><span className="handoff-icon">⇄</span><small>PASS &amp; PLAY · DEVICE HANDOFF</small><h2>Pass the phone to<br /><em>{handoffPlayer}</em></h2><p>The board is ready for the next player. Hand over the phone, then tap below to reveal the game.</p><button className="primary-button" onClick={readyForNextTurn}>I’m ready — show the board <b>↗</b></button><span className="handoff-confidential">KEEP THE POSITION HIDDEN UNTIL THE NEXT PLAYER IS READY</span></div></div>}
            {promotion && <div className="promotion-overlay"><div className="promotion-dialog"><small>PROMOTION</small><h3>Choose your piece</h3><div>{(['q','r','b','n'] as const).map((piece) => <button key={piece} onClick={() => void playMove(promotion.from, promotion.to, piece)}><span>{GLYPH[promotion.color][piece]}</span><small>{PIECE_NAME[piece]}</small></button>)}</div><button className="text-link" onClick={() => setPromotion(null)}>Cancel</button></div></div>}
            {gameEnded && <div className="result-overlay"><div className="result-dialog"><span className="result-crown">♛</span><small>MATCH COMPLETE</small><h2>{currentOutcome?.winner ? currentOutcome.winner + ' wins' : 'Draw game'}</h2><p>{currentOutcome?.reason || 'Game completed'}</p><div><button className="primary-button" onClick={exportPgn}>Export PGN</button><button className="secondary-button" onClick={restartMatch}>{isOnline ? 'Return to arena' : 'Rematch'}</button></div><button className="text-link" onClick={() => void backHome()}>Return to arena</button></div></div>}
          </div><div className="file-rail">{boardFiles.map((file) => <span key={file}>{file}</span>)}</div></div>
          <div className="player-strip"><div className={'player-piece ' + (bottomColor === 'w' ? 'light-avatar' : 'dark-avatar')}>{bottomColor === 'w' ? '♔' : '♚'}</div><div className="player-meta"><b>{playerName(bottomColor)}</b><small>{playerTag(bottomColor)}</small></div><div className={'clock ' + (active === bottomColor && !gameEnded ? 'clock-active' : '')}>{timed ? formatClock(time[bottomColor]) : '— : —'}</div></div>
          <div className="board-toolbar"><span><i className={active === 'w' ? 'turn-white' : 'turn-black'} />{gameEnded ? 'MATCH FINISHED' : active === 'w' ? 'WHITE TO MOVE' : 'BLACK TO MOVE'}</span><div><button onClick={() => setFlipped((value) => !value)}>⇅ Flip</button>{!isOnline && <button className={autoRotate ? 'toolbar-enabled' : ''} onClick={() => setAutoRotate((value) => !value)}>↻ Auto {autoRotate ? 'on' : 'off'}</button>}{!isOnline && <button className={showPassScreen ? 'toolbar-enabled' : ''} onClick={() => setShowPassScreen((value) => !value)}>◉ Handoff {showPassScreen ? 'on' : 'off'}</button>}<button onClick={() => setSettingsOpen((value) => !value)}>◈ Style</button></div></div>
        </div>
        <aside className="game-sidebar"><section className="sidebar-panel" id="move-history"><div className="sidebar-heading"><div><small>THE GAME</small><h3>Move history</h3></div><span>{history.length} PLY</span></div><div className="move-list">{moveRows.length ? moveRows.map((row) => <div className="move-row" key={row.n}><span>{row.n}.</span><b>{row.w}</b><b>{row.b || '·'}</b></div>) : <div className="empty-moves"><span>♘</span><b>Awaiting the opening move</b><small>Select a piece to see legal moves.</small></div>}</div><div className="captured-row"><div><small>WHITE CAPTURED</small><span>{captured.filter((item) => item.color === 'b').map((item, i) => <b key={i}>{GLYPH.b[item.type as PieceSymbol]}</b>)}</span></div><div><small>BLACK CAPTURED</small><span>{captured.filter((item) => item.color === 'w').map((item, i) => <b key={i}>{GLYPH.w[item.type as PieceSymbol]}</b>)}</span></div></div></section>
          <section className="sidebar-panel" id="match-actions"><div className="sidebar-heading"><div><small>MATCH CONTROL</small><h3>Actions</h3></div><span>● LIVE</span></div>{opponentOfferedDraw && <div className="draw-incoming"><b>Opponent offered a draw</b><div><button onClick={() => void gameAction('game.draw_response', { accept: true })} disabled={onlineBusy}>Accept</button><button onClick={() => void gameAction('game.draw_response', { accept: false })} disabled={onlineBusy}>Decline</button></div></div>}<div className="action-grid"><button onClick={() => void offerDraw()} disabled={gameEnded || onlineBusy || (isOnline && onlineGame?.draw_offered_by === user?.id)}>♧ <span>Offer draw</span></button><button onClick={() => void resign()} disabled={gameEnded || onlineBusy}>⚑ <span>Resign</span></button>{canClaimDraw(game) && <button onClick={() => void claimDraw()} disabled={gameEnded || onlineBusy}>½ <span>Claim draw</span></button>}<button onClick={exportPgn}>⇩ <span>Export PGN</span></button><button onClick={() => setFlipped((value) => !value)}>⇄ <span>Flip board</span></button></div><p className="security-note">{isOnline ? 'Moves, turns and clocks are checked by the Chess server.' : 'Pass the device after each move. Your local game stays here.'}</p></section>
          {isOnline && <section className="sidebar-panel room-status"><small>ONLINE SESSION</small><b>{onlineStatus}</b><span>Room {onlineGame?.room_code || '—'}</span><button className="text-link" onClick={() => void copyInvite()}>Copy invite link ↗</button></section>}
        </aside></div><nav className="mobile-game-nav" aria-label="Game shortcuts"><button onClick={() => document.getElementById('board-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}><span>♟</span>Board</button><button onClick={() => document.getElementById('move-history')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}><span>☷</span>Moves</button><button onClick={() => document.getElementById('match-actions')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}><span>⚑</span>Actions</button></nav>
      </section>}

      {authOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setAuthOpen(false); }}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"><button className="modal-x" onClick={() => setAuthOpen(false)}>×</button><span className="auth-knight">♞</span><small>YOUR CHESS IDENTITY</small><h2 id="auth-title">{needsUsername ? 'Create your Chess ID.' : authMode === 'signup' ? 'Join the arena.' : 'Welcome back.'}</h2><p>Chess usernames and game records use separate Chess tables and a separate sign-in session in this browser.</p>
        {needsUsername ? <form onSubmit={createProfile}><label>CHESS USERNAME<input required minLength={3} maxLength={20} pattern="[A-Za-z0-9_]{3,20}" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="your_chess_name" /></label><button className="primary-button auth-submit" disabled={authBusy}>Finish Chess setup ↗</button></form>
          : <form onSubmit={signInOrSignUp}>{authMode === 'signup' && <label>CHESS USERNAME<input required minLength={3} maxLength={20} pattern="[A-Za-z0-9_]{3,20}" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="your_chess_name" /></label>}<label>EMAIL ADDRESS<input required type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" /></label><label>PASSWORD<input required type="password" minLength={8} autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="At least 8 characters" /></label><button className="primary-button auth-submit" disabled={authBusy}>{authBusy ? 'Please wait…' : authMode === 'signup' ? 'Create Chess account ↗' : 'Sign in ↗'}</button><button type="button" className="auth-toggle" onClick={() => { setAuthMode(authMode === 'signup' ? 'login' : 'signup'); setAuthMessage(''); }}>{authMode === 'signup' ? 'Already registered? Sign in' : 'New here? Create an account'}</button></form>}
        {authMessage && <p className="auth-message">{authMessage}</p>}<small className="auth-foot">Use a unique password. Never share it.</small>
      </section></div>}
    </main>
  );
}
