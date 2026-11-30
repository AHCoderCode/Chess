import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess, type Color, type PieceSymbol, type Square } from 'chess.js';
import { Peer, type DataConnection } from 'peerjs';
import {
  canClaimDraw,
  cloneChess,
  formatClock,
  getAutomaticResult,
  getCapturedPieces,
  legalMovesFrom,
  pgnWithHeaders,
  replayToPly,
  TIME_CONTROLS,
  type GameResult,
  type TimeControlId,
} from './chess';

type Screen = 'home' | 'setup' | 'game' | 'review';
type GameMode = 'local' | 'online';
type DrawState = 'none' | 'offered' | 'incoming';
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }> };
type NetMessage = { type: string; [key: string]: unknown };
type LocalSave = {
  pgn: string;
  white: string;
  black: string;
  timeControl: TimeControlId;
  clocks: { w: number; b: number };
  autoRotate: boolean;
  passCue: boolean;
  savedAt: number;
};
type LocalRecord = {
  id: string;
  pgn: string;
  white: string;
  black: string;
  result: GameResult;
  timeControl: TimeControlId;
  playedAt: number;
};

const SAVE_KEY = 'chess.local.in-progress.v1';
const RECORDS_KEY = 'chess.local.records.v1';
const BOARD_PIECES: Record<Color, Record<PieceSymbol, string>> = {
  w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
  b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
};
const PIECE_NAMES: Record<string, string> = {
  p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King',
};

function readLocalSave(): LocalSave | null {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as LocalSave;
    if (typeof value.pgn !== 'string' || typeof value.white !== 'string' || typeof value.black !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}

function readRecords(): LocalRecord[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECORDS_KEY) ?? '[]') as LocalRecord[];
    return Array.isArray(value) ? value.slice(0, 12) : [];
  } catch {
    return [];
  }
}

function loadPgn(pgn: string): Chess {
  const chess = new Chess();
  if (pgn.trim()) chess.loadPgn(pgn);
  return chess;
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(timestamp);
}

function findKingSquare(chess: Chess, color: Color): Square | null {
  const board = chess.board();
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      const piece = board[row][col];
      if (piece?.type === 'k' && piece.color === color) return `${'abcdefgh'[col]}${8 - row}` as Square;
    }
  }
  return null;
}

function resultLabel(result: GameResult | null): string {
  if (!result) return 'Game in progress';
  return result.winner ? `${result.winner} wins` : 'Draw';
}

function App() {
  const [screen, setScreen] = useState<Screen>('home');
  const [mode, setMode] = useState<GameMode>('local');
  const [game, setGame] = useState<Chess>(() => new Chess());
  const gameRef = useRef<Chess>(game);
  const updateGame = useCallback((next: Chess) => {
    gameRef.current = next;
    setGame(next);
  }, []);

  const [whiteName, setWhiteName] = useState('Player 1');
  const [blackName, setBlackName] = useState('Player 2');
  const [onlineName, setOnlineName] = useState('');
  const [timeControl, setTimeControl] = useState<TimeControlId>('10+0');
  const [clocks, setClocks] = useState({ w: 600_000, b: 600_000 });
  const [autoRotate, setAutoRotate] = useState(true);
  const [passCue, setPassCue] = useState(true);
  const [passCueLabel, setPassCueLabel] = useState('');
  const [boardFlipped, setBoardFlipped] = useState(false);
  const [boardTheme, setBoardTheme] = useState<'forest' | 'walnut' | 'ocean'>('forest');
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<{ from: Square; to: Square; color: Color } | null>(null);
  const [result, setResult] = useState<GameResult | null>(null);
  const resultRef = useRef<GameResult | null>(null);
  const [reviewPly, setReviewPly] = useState<number | null>(null);
  const [drawState, setDrawState] = useState<DrawState>('none');
  const [onlineStatus, setOnlineStatus] = useState('Offline');
  const [isHost, setIsHost] = useState(false);
  const isHostRef = useRef(false);
  const [roomId, setRoomId] = useState('');
  const [inviteLink, setInviteLink] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [joinError, setJoinError] = useState('');
  const [copyMessage, setCopyMessage] = useState('');
  const [savedLocal, setSavedLocal] = useState<LocalSave | null>(() => readLocalSave());
  const [records, setRecords] = useState<LocalRecord[]>(() => readRecords());
  const [showSettings, setShowSettings] = useState(false);
  const [toast, setToast] = useState('');
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const clocksRef = useRef(clocks);
  const clockTickRef = useRef(Date.now());

  const peerRef = useRef<Peer | null>(null);
  const connectionRef = useRef<DataConnection | null>(null);
  const remoteJoinedRef = useRef(false);
  const namesRef = useRef({ white: whiteName, black: blackName });
  const modeRef = useRef<GameMode>(mode);

  useEffect(() => { namesRef.current = { white: whiteName, black: blackName }; }, [whiteName, blackName]);
  useEffect(() => { modeRef.current = mode; }, [mode]);
  useEffect(() => { clocksRef.current = clocks; }, [clocks]);
  useEffect(() => { isHostRef.current = isHost; }, [isHost]);
  useEffect(() => { resultRef.current = result; }, [result]);

  const selectedTime = TIME_CONTROLS.find((item) => item.id === timeControl) ?? TIME_CONTROLS[7];
  const isTimed = mode === 'local' && selectedTime.minutes > 0;
  const activeColor = game.turn();
  const pgn = game.pgn();
  const reviewGame = useMemo(() => reviewPly === null ? game : replayToPly(pgn, reviewPly), [game, pgn, reviewPly]);
  const visibleGame = screen === 'review' ? reviewGame : game;
  const isReviewing = screen === 'review';
  const blackAtBottom = mode === 'local' && autoRotate ? game.turn() === 'b' : boardFlipped;
  const files = blackAtBottom ? ['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a'] : ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const ranks = blackAtBottom ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const selectedMoves = selectedSquare && !isReviewing ? legalMovesFrom(game, selectedSquare) : [];
  const selectedDestinations = new Map<Square, (typeof selectedMoves)[number]>(selectedMoves.map((move) => [move.to, move] as const));
  const checkedSquare = visibleGame.isCheck() ? findKingSquare(visibleGame, visibleGame.turn()) : null;
  const visibleHistory = visibleGame.history({ verbose: true });
  const visibleLastMove = visibleHistory[visibleHistory.length - 1];
  const captured = getCapturedPieces(visibleGame);
  const capturedByWhite = captured.filter((piece) => piece.color === 'b');
  const capturedByBlack = captured.filter((piece) => piece.color === 'w');
  const historySans = game.history();
  const claimableDraw = canClaimDraw(game) && !result;
  const canMoveOnline = mode !== 'online' || (onlineStatus === 'Connected' && (isHost ? game.turn() === 'w' : game.turn() === 'b'));

  useEffect(() => {
    const handler = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    const installed = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', handler);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('beforeinstallprompt', handler);
      window.removeEventListener('appinstalled', installed);
    };
  }, []);

  async function installApplication() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const invite = hash.get('join');
    if (invite) {
      setJoinCode(invite);
      setJoinError('Invite link detected. Enter your name and join the room.');
      setScreen('home');
    }
  }, []);

  useEffect(() => {
    if (screen !== 'game' || mode !== 'local' || result || !isTimed || reviewPly !== null) return;
    clockTickRef.current = Date.now();
    const tick = window.setInterval(() => {
      const now = Date.now();
      const elapsed = Math.max(0, now - clockTickRef.current);
      clockTickRef.current = now;
      if (elapsed > 0) {
        setClocks((previous) => ({ ...previous, [activeColor]: Math.max(0, previous[activeColor] - elapsed) }));
      }
    }, 100);
    return () => window.clearInterval(tick);
  }, [screen, mode, result, isTimed, reviewPly, activeColor]);

  useEffect(() => {
    if (screen !== 'game' || mode !== 'local' || result || !isTimed || reviewPly !== null || clocks[activeColor] > 0) return;
    const other = activeColor === 'w' ? 'b' : 'w';
    const outcome: GameResult = gameRef.current.isInsufficientMaterial()
      ? { winner: null, reason: 'Time expired — insufficient mating material' }
      : { winner: other === 'w' ? 'White' : 'Black', reason: `${activeColor === 'w' ? 'White' : 'Black'} ran out of time` };
    finishGame(outcome);
  }, [clocks, activeColor, screen, mode, result, isTimed, reviewPly]);

  useEffect(() => {
    if (screen !== 'game' || mode !== 'local' || result) return;
    const save = (): LocalSave => ({
      pgn: gameRef.current.pgn(), white: namesRef.current.white, black: namesRef.current.black, timeControl,
      clocks: clocksRef.current, autoRotate, passCue, savedAt: Date.now(),
    });
    const persist = () => {
      try { localStorage.setItem(SAVE_KEY, JSON.stringify(save())); } catch { /* Storage may be unavailable in private browsing. */ }
    };
    persist();
    setSavedLocal(save());
    const timer = window.setInterval(persist, 1000);
    return () => window.clearInterval(timer);
  }, [screen, mode, game, whiteName, blackName, timeControl, autoRotate, passCue, result]);

  useEffect(() => {
    if (!passCueLabel) return;
    const timer = window.setTimeout(() => setPassCueLabel(''), 1150);
    return () => window.clearTimeout(timer);
  }, [passCueLabel]);

  useEffect(() => {
    return () => {
      connectionRef.current?.close();
      peerRef.current?.destroy();
    };
  }, []);

  function showToast(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(''), 2200);
  }

  function updateResult(next: GameResult | null) {
    resultRef.current = next;
    setResult(next);
  }

  function storeLocalRecord(outcome: GameResult, finalGame: Chess) {
    const record: LocalRecord = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      pgn: pgnWithHeaders(finalGame, whiteName, blackName, timeControl, outcome),
      white: whiteName,
      black: blackName,
      result: outcome,
      timeControl,
      playedAt: Date.now(),
    };
    const next = [record, ...readRecords()].slice(0, 12);
    try {
      localStorage.setItem(RECORDS_KEY, JSON.stringify(next));
      localStorage.removeItem(SAVE_KEY);
    } catch { /* A completed game still remains available in the current screen. */ }
    setRecords(next);
    setSavedLocal(null);
  }

  function finishGame(outcome: GameResult) {
    if (resultRef.current) return;
    updateResult(outcome);
    setSelectedSquare(null);
    setPendingPromotion(null);
    if (modeRef.current === 'local') storeLocalRecord(outcome, gameRef.current);
    if (modeRef.current === 'online' && isHostRef.current) {
      connectionRef.current?.send({ type: 'result', result: outcome });
      connectionRef.current?.send({
        type: 'state', pgn: gameRef.current.pgn(), result: outcome,
        white: namesRef.current.white, black: namesRef.current.black,
      });
    }
  }

  function applyValidatedMove(from: Square, to: Square, promotion?: string) {
    const current = gameRef.current;
    const mover = current.turn();
    const next = cloneChess(current);
    try {
      next.move({ from, to, ...(promotion ? { promotion } : {}) });
    } catch {
      showToast('That move is not legal in this position.');
      return false;
    }
    updateGame(next);
    setSelectedSquare(null);
    setPendingPromotion(null);
    if (modeRef.current === 'local' && isTimed) {
      const increment = selectedTime.increment * 1000;
      if (increment) setClocks((previous) => ({ ...previous, [mover]: previous[mover] + increment }));
      if (passCue) setPassCueLabel(mover === 'w' ? `Pass to ${blackName}` : `Pass to ${whiteName}`);
    }
    const automatic = getAutomaticResult(next);
    if (automatic) {
      updateResult(automatic);
      if (modeRef.current === 'local') storeLocalRecord(automatic, next);
    }
    if (modeRef.current === 'online' && isHostRef.current) {
      connectionRef.current?.send({
        type: 'state', pgn: next.pgn(), result: automatic,
        white: namesRef.current.white, black: namesRef.current.black,
      });
    }
    return true;
  }

  function attemptMove(from: Square, to: Square) {
    if (result || isReviewing || !canMoveOnline) return;
    const possible = legalMovesFrom(game, from).filter((move) => move.to === to);
    if (!possible.length) {
      showToast('That square is not a legal destination.');
      return;
    }
    const promotionMove = possible.find((move) => move.promotion);
    if (promotionMove) {
      setPendingPromotion({ from, to, color: game.turn() });
      return;
    }
    if (mode === 'online' && !isHost) {
      connectionRef.current?.send({ type: 'move', from, to });
      setSelectedSquare(null);
      showToast('Move sent — waiting for the host to confirm.');
      return;
    }
    applyValidatedMove(from, to);
  }

  function choosePromotion(piece: 'q' | 'r' | 'b' | 'n') {
    if (!pendingPromotion) return;
    if (mode === 'online' && !isHost) {
      connectionRef.current?.send({ type: 'move', from: pendingPromotion.from, to: pendingPromotion.to, promotion: piece });
      setPendingPromotion(null);
      setSelectedSquare(null);
      return;
    }
    applyValidatedMove(pendingPromotion.from, pendingPromotion.to, piece);
  }

  function handleSquareClick(square: Square) {
    if (screen !== 'game' || result || !canMoveOnline || isReviewing) return;
    const piece = game.get(square);
    if (selectedSquare) {
      if (selectedSquare === square) {
        setSelectedSquare(null);
        return;
      }
      if (selectedDestinations.has(square)) {
        attemptMove(selectedSquare, square);
        return;
      }
    }
    const ownTurn = mode === 'local'
      ? piece?.color === game.turn()
      : piece?.color === (isHost ? 'w' : 'b');
    if (piece && ownTurn) {
      setSelectedSquare(square);
      return;
    }
    if (piece && piece.color !== game.turn()) showToast('It is the other player’s turn.');
    setSelectedSquare(null);
  }

  function startLocalGame() {
    const hasActive = Boolean(readLocalSave());
    if (hasActive && !window.confirm('Start a new game and replace the saved unfinished local game?')) return;
    closeOnlineConnection();
    setMode('local');
    setIsHost(false);
    setWhiteName(whiteName.trim() || 'White');
    setBlackName(blackName.trim() || 'Black');
    const initial = new Chess();
    updateGame(initial);
    const chosen = TIME_CONTROLS.find((item) => item.id === timeControl)!;
    setClocks({ w: chosen.minutes * 60_000, b: chosen.minutes * 60_000 });
    updateResult(null);
    setReviewPly(null);
    setDrawState('none');
    setSelectedSquare(null);
    setBoardFlipped(false);
    setScreen('game');
  }

  function resumeLocalGame() {
    const save = readLocalSave();
    if (!save) return;
    closeOnlineConnection();
    setMode('local');
    setWhiteName(save.white);
    setBlackName(save.black);
    setTimeControl(save.timeControl);
    const restoredGame = loadPgn(save.pgn);
    const restoredClocks = { ...save.clocks };
    const savedTimeControl = TIME_CONTROLS.find((item) => item.id === save.timeControl);
    if (savedTimeControl && savedTimeControl.minutes > 0 && Number.isFinite(save.savedAt)) {
      const elapsedWhileAway = Math.max(0, Date.now() - save.savedAt);
      const runningColor = restoredGame.turn();
      restoredClocks[runningColor] = Math.max(0, restoredClocks[runningColor] - elapsedWhileAway);
    }
    setClocks(restoredClocks);
    setAutoRotate(save.autoRotate);
    setPassCue(save.passCue);
    updateGame(restoredGame);
    updateResult(null);
    setReviewPly(null);
    setScreen('game');
  }

  function closeOnlineConnection() {
    connectionRef.current?.close();
    connectionRef.current = null;
    peerRef.current?.destroy();
    peerRef.current = null;
    remoteJoinedRef.current = false;
    setRoomId('');
    setInviteLink('');
    setOnlineStatus('Offline');
  }

  function broadcastHostState(nextGame = gameRef.current, nextResult = resultRef.current) {
    connectionRef.current?.send({
      type: 'state', pgn: nextGame.pgn(), result: nextResult,
      white: namesRef.current.white, black: namesRef.current.black,
    });
  }

  function attachHostConnection(connection: DataConnection) {
    if (remoteJoinedRef.current || connectionRef.current) {
      connection.on('open', () => connection.send({ type: 'room-full' }));
      connection.close();
      return;
    }
    connectionRef.current = connection;
    connection.on('open', () => setOnlineStatus('Waiting for player'));
    connection.on('data', (raw) => {
      const message = raw as NetMessage;
      if (message.type === 'join') {
        if (remoteJoinedRef.current) {
          connection.send({ type: 'room-full' });
          connection.close();
          return;
        }
        remoteJoinedRef.current = true;
        const guest = String(message.name ?? 'Guest').trim().slice(0, 24) || 'Guest';
        setBlackName(guest);
        namesRef.current = { white: namesRef.current.white, black: guest };
        setOnlineStatus('Connected');
        connection.send({
          type: 'init', pgn: gameRef.current.pgn(),
          white: namesRef.current.white, black: guest,
        });
        return;
      }
      if (message.type === 'move') {
        const current = gameRef.current;
        if (resultRef.current || current.turn() !== 'b') {
          connection.send({ type: 'move-rejected', reason: 'It is not Black’s turn.' });
          return;
        }
        const fromValue = String(message.from ?? '');
        const toValue = String(message.to ?? '');
        const from = /^[a-h][1-8]$/.test(fromValue) ? fromValue as Square : null;
        const to = /^[a-h][1-8]$/.test(toValue) ? toValue as Square : null;
        const promotionValue = typeof message.promotion === 'string' ? message.promotion : undefined;
        const promotion = promotionValue && ['q', 'r', 'b', 'n'].includes(promotionValue) ? promotionValue : undefined;
        const legal = Boolean(from && to && (!promotionValue || promotion) && legalMovesFrom(current, from).some((move) => move.to === to && (move.promotion ? move.promotion === promotion : !promotion)));
        if (!legal) {
          connection.send({ type: 'move-rejected', reason: 'The move was rejected as illegal.' });
          return;
        }
        applyValidatedMove(from, to, promotion);
        return;
      }
      if (message.type === 'draw-offer') {
        setDrawState('incoming');
        return;
      }
      if (message.type === 'draw-accept') {
        finishGame({ winner: null, reason: 'Draw by agreement' });
        setDrawState('none');
        return;
      }
      if (message.type === 'draw-decline') {
        setDrawState('none');
        showToast('The draw offer was declined.');
        return;
      }
      if (message.type === 'resign') {
        finishGame({ winner: 'White', reason: 'Black resigned' });
      }
    });
    connection.on('close', () => {
      if (connectionRef.current === connection) {
        connectionRef.current = null;
        remoteJoinedRef.current = false;
        setOnlineStatus('Opponent disconnected');
      }
    });
    connection.on('error', () => setOnlineStatus('Connection issue'));
  }

  function createOnlineRoom() {
    closeOnlineConnection();
    const hostName = onlineName.trim() || 'White';
    setMode('online');
    setIsHost(true);
    isHostRef.current = true;
    setWhiteName(hostName);
    setBlackName('Waiting for player');
    namesRef.current = { white: hostName, black: 'Waiting for player' };
    setTimeControl('untimed');
    setClocks({ w: 0, b: 0 });
    updateGame(new Chess());
    updateResult(null);
    setReviewPly(null);
    setScreen('game');
    setOnlineStatus('Connecting to room service');
    const peer = new Peer();
    peerRef.current = peer;
    peer.on('open', (id) => {
      setRoomId(id);
      const url = new URL(window.location.href);
      url.hash = `join=${encodeURIComponent(id)}`;
      setInviteLink(url.toString());
      setOnlineStatus('Waiting for player');
    });
    peer.on('connection', attachHostConnection);
    peer.on('disconnected', () => setOnlineStatus('Signalling server disconnected'));
    peer.on('error', (error) => {
      setOnlineStatus('Connection error');
      showToast(`Online room error: ${error.type}`);
    });
  }

  function joinOnlineRoom() {
    let target = joinCode.trim();
    if (target.startsWith('http://') || target.startsWith('https://')) {
      try { target = new URL(target).hash.slice(1).split('=')[1] ?? target; } catch { /* Keep the raw value and show the connection error below. */ }
    }
    if (!target) {
      setJoinError('Enter the room code from your friend’s invite.');
      return;
    }
    closeOnlineConnection();
    setJoinError('Connecting to your friend…');
    setMode('online');
    setIsHost(false);
    isHostRef.current = false;
    setTimeControl('untimed');
    setClocks({ w: 0, b: 0 });
    setOnlineStatus('Connecting');
    const guestName = onlineName.trim() || 'Black';
    const peer = new Peer();
    peerRef.current = peer;
    peer.on('open', () => {
      const connection = peer.connect(target, { reliable: true });
      connectionRef.current = connection;
      connection.on('open', () => {
        connection.send({ type: 'join', name: guestName });
        setOnlineStatus('Joining room');
      });
      connection.on('data', (raw) => {
        const message = raw as NetMessage;
        if (message.type === 'room-full') {
          setOnlineStatus('Room full');
          setJoinError('This room already has two players. Ask for a new invite.');
          connection.close();
          return;
        }
        if (message.type === 'init') {
          const nextGame = loadPgn(String(message.pgn ?? ''));
          updateGame(nextGame);
          setWhiteName(String(message.white ?? 'White'));
          setBlackName(guestName);
          namesRef.current = { white: String(message.white ?? 'White'), black: guestName };
          setOnlineStatus('Connected');
          setJoinError('');
          setScreen('game');
          window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
          return;
        }
        if (message.type === 'state') {
          const nextGame = loadPgn(String(message.pgn ?? ''));
          updateGame(nextGame);
          if (message.white) setWhiteName(String(message.white));
          if (message.black) setBlackName(String(message.black));
          if (message.white || message.black) namesRef.current = { white: String(message.white ?? namesRef.current.white), black: String(message.black ?? namesRef.current.black) };
          const outcome = message.result as GameResult | null;
          if (outcome) updateResult(outcome);
          return;
        }
        if (message.type === 'result') {
          updateResult(message.result as GameResult);
          return;
        }
        if (message.type === 'draw-offer') {
          setDrawState('incoming');
          return;
        }
        if (message.type === 'draw-decline') {
          setDrawState('none');
          showToast('The draw offer was declined.');
          return;
        }
        if (message.type === 'move-rejected') {
          showToast(String(message.reason ?? 'Move rejected.'));
          return;
        }
      });
      connection.on('close', () => setOnlineStatus('Opponent disconnected'));
      connection.on('error', () => setOnlineStatus('Connection issue'));
    });
    peer.on('error', (error) => {
      setOnlineStatus('Connection error');
      setJoinError(error.type === 'peer-unavailable' ? 'Room not found. Check the invite code and try again.' : `Connection failed: ${error.type}`);
    });
  }

  function offerDraw() {
    if (result) return;
    if (mode === 'local') {
      setDrawState('incoming');
      return;
    }
    if (!isHost && onlineStatus === 'Connected') {
      connectionRef.current?.send({ type: 'draw-offer' });
      setDrawState('offered');
    } else if (isHost && onlineStatus === 'Connected') {
      connectionRef.current?.send({ type: 'draw-offer' });
      setDrawState('offered');
    }
  }

  function acceptDraw() {
    if (mode === 'online' && !isHost) connectionRef.current?.send({ type: 'draw-accept' });
    finishGame({ winner: null, reason: 'Draw by agreement' });
    setDrawState('none');
  }

  function declineDraw() {
    if (mode === 'online' && !isHost) connectionRef.current?.send({ type: 'draw-decline' });
    else if (mode === 'online' && isHost) connectionRef.current?.send({ type: 'draw-decline' });
    setDrawState('none');
  }

  function resign() {
    const side = mode === 'online' ? (isHost ? 'White' : 'Black') : (game.turn() === 'w' ? 'White' : 'Black');
    if (!window.confirm(`Are you sure ${side} resigns this game?`)) return;
    if (mode === 'online' && !isHost) {
      connectionRef.current?.send({ type: 'resign' });
      return;
    }
    const winner = side === 'White' ? 'Black' : 'White';
    finishGame({ winner, reason: `${side} resigned` });
  }

  async function copyInvite() {
    if (!inviteLink) return;
    try {
      await navigator.clipboard.writeText(inviteLink);
      setCopyMessage('Invite link copied');
      window.setTimeout(() => setCopyMessage(''), 1800);
    } catch {
      setCopyMessage('Copy is unavailable in this browser');
    }
  }

  function exportPgn() {
    const text = pgnWithHeaders(game, whiteName, blackName, timeControl, result);
    const blob = new Blob([text], { type: 'application/x-chess-pgn;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `chess-${new Date().toISOString().slice(0, 10)}.pgn`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function backToLobby() {
    closeOnlineConnection();
    setScreen('home');
    setReviewPly(null);
    setSelectedSquare(null);
    setPendingPromotion(null);
    updateResult(null);
    setDrawState('none');
  }

  function rematchLocal() {
    const initial = new Chess();
    updateGame(initial);
    setClocks({ w: selectedTime.minutes * 60_000, b: selectedTime.minutes * 60_000 });
    updateResult(null);
    setReviewPly(null);
    setDrawState('none');
    setScreen('game');
  }

  function loadRecord(record: LocalRecord) {
    setMode('local');
    setWhiteName(record.white);
    setBlackName(record.black);
    setTimeControl(record.timeControl);
    updateGame(loadPgn(record.pgn));
    updateResult(record.result);
    setReviewPly(0);
    setScreen('review');
  }

  function openReview() {
    setReviewPly(0);
    setScreen('review');
    setSelectedSquare(null);
  }

  function returnToLiveBoard() {
    setReviewPly(null);
    setScreen('game');
  }

  function playReviewPly(ply: number) {
    const total = historySans.length;
    setReviewPly(Math.min(total, Math.max(0, ply)));
    setScreen('review');
  }

  const historyRows = useMemo(() => {
    const rows: { number: number; white?: string; black?: string; whitePly?: number; blackPly?: number }[] = [];
    for (let i = 0; i < historySans.length; i += 2) {
      rows.push({ number: Math.floor(i / 2) + 1, white: historySans[i], black: historySans[i + 1], whitePly: i + 1, blackPly: i + 2 });
    }
    return rows;
  }, [historySans.join('|')]);

  const currentPly = reviewPly ?? historySans.length;
  const gameTitle = mode === 'local' ? 'Local 2-player' : 'Online private room';

  return (
    <main className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={backToLobby} aria-label="Return to Chess home">
          <span className="brand-mark">♞</span>
          <span className="brand-copy"><strong>CHESS</strong><small>PLAY BEAUTIFULLY</small></span>
        </button>
        <div className="topbar-right">
          {screen === 'game' || screen === 'review' ? (
            <span className={`mode-pill ${mode}`}><i />{gameTitle}</span>
          ) : <span className="topbar-note">A quiet place for great games.</span>}
          {installPrompt && <button className="install-button" onClick={installApplication}>Install app ↓</button>}
          <button className="icon-button" onClick={() => setShowSettings((value) => !value)} aria-label="Open settings" title="Settings">⚙</button>
        </div>
      </header>

      {showSettings && (
        <section className="settings-popover">
          <div className="settings-head"><strong>Appearance</strong><button className="text-button" onClick={() => setShowSettings(false)}>Close</button></div>
          <label className="setting-row">Board palette
            <select value={boardTheme} onChange={(event) => setBoardTheme(event.target.value as typeof boardTheme)}>
              <option value="forest">Forest</option><option value="walnut">Walnut</option><option value="ocean">Ocean</option>
            </select>
          </label>
          <p className="settings-footnote">Your board preference stays active for this browser session.</p>
        </section>
      )}

      {screen === 'home' && (
        <section className="home-view">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-line" /> THE GAME, WITHOUT THE NOISE</div>
            <h1>Every move<br /><em>means something.</em></h1>
            <p className="hero-subtitle">A focused chess room for two people. Challenge a friend online, or share one board and play side by side.</p>
            <div className="hero-proof"><span>♙</span><span>No computer opponents</span><b /> <span>Standard chess rules</span></div>
          </div>

          <div className="home-grid">
            <article className="mode-card local-card">
              <div className="card-topline"><span className="card-icon">♟</span><span className="available-tag"><i /> READY ON THIS DEVICE</span></div>
              <div>
                <p className="card-kicker">01 / PASS &amp; PLAY</p>
                <h2>Two players.<br />One board.</h2>
                <p className="card-description">Take turns on the same screen. No account, no internet, no setup friction.</p>
              </div>
              <button className="primary-button" onClick={() => setScreen('setup')}>Play on this device <span>→</span></button>
              {savedLocal && <button className="resume-button" onClick={resumeLocalGame}>↻ Resume unfinished game</button>}
              <div className="card-watermark">♔</div>
            </article>

            <article className="mode-card online-card">
              <div className="card-topline"><span className="card-icon online-icon">⌁</span><span className="available-tag online-tag"><i /> FRIEND INVITE</span></div>
              <div>
                <p className="card-kicker">02 / ONLINE FRIENDS</p>
                <h2>Across the<br />distance.</h2>
                <p className="card-description">Create a private room and send a link to one friend. The host validates every move with the chess rules engine.</p>
              </div>
              <label className="field-label">YOUR DISPLAY NAME
                <input value={onlineName} onChange={(event) => setOnlineName(event.target.value)} maxLength={24} placeholder="Your name" />
              </label>
              <button className="primary-button online-button" onClick={createOnlineRoom}>Create private room <span>→</span></button>
              <div className="join-divider"><span /> OR JOIN A FRIEND <span /></div>
              <div className="join-row">
                <input aria-label="Room code" value={joinCode} onChange={(event) => setJoinCode(event.target.value)} placeholder="Paste room code or invite ID" />
                <button className="join-button" onClick={joinOnlineRoom}>Join</button>
              </div>
              {joinError && <p className="join-message">{joinError}</p>}
              <div className="card-watermark online-watermark">♜</div>
            </article>
          </div>

          <div className="home-lower">
            <div className="principle-note"><span className="note-symbol">✳</span><div><strong>Chess, not chess against a machine.</strong><p>Every match is between two real people. There are no bots or automated opponents.</p></div></div>
            <div className="recent-panel">
              <div className="section-heading"><div><span className="card-kicker">YOUR DEVICE</span><h3>Recent local games</h3></div><span className="record-count">{records.length} SAVED</span></div>
              {records.length === 0 ? <p className="empty-records">Your completed pass-and-play games will appear here.</p> : (
                <div className="record-list">
                  {records.slice(0, 3).map((record) => (
                    <button className="record-row" key={record.id} onClick={() => loadRecord(record)}>
                      <span className="record-players"><strong>{record.white}</strong><small>vs</small><strong>{record.black}</strong></span>
                      <span className={`record-result ${record.result.winner ? 'decided' : ''}`}>{resultLabel(record.result)}</span>
                      <span className="record-date">{formatDate(record.playedAt)}</span><span className="record-arrow">↗</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <footer className="home-footer"><span>CHESS / 2026</span><span>BUILT FOR TWO HUMAN PLAYERS</span><a href="https://github.com/AHCoderCode/Chess" target="_blank" rel="noreferrer">SOURCE ↗</a></footer>
        </section>
      )}

      {screen === 'setup' && (
        <section className="setup-view">
          <button className="back-link" onClick={() => setScreen('home')}>← Back to home</button>
          <div className="setup-heading"><div className="eyebrow">LOCAL GAME / SETUP</div><h1>Make it <em>your match.</em></h1><p>Two people, one device. Choose names and a clock, then start playing.</p></div>
          <div className="setup-card">
            <div className="setup-players">
              <label className="field-label">WHITE PLAYER<input value={whiteName} onChange={(event) => setWhiteName(event.target.value)} maxLength={24} placeholder="White player" /></label>
              <div className="versus-mark">VS</div>
              <label className="field-label">BLACK PLAYER<input value={blackName} onChange={(event) => setBlackName(event.target.value)} maxLength={24} placeholder="Black player" /></label>
            </div>
            <div className="setup-divider" />
            <div className="field-label">TIME CONTROL <span className="field-hint">Choose a preset or keep it untimed</span></div>
            <div className="time-grid">
              {TIME_CONTROLS.map((item) => (
                <button key={item.id} className={`time-option ${timeControl === item.id ? 'selected' : ''}`} onClick={() => setTimeControl(item.id)}>
                  <strong>{item.id === 'untimed' ? '∞' : item.label}</strong><small>{item.category}</small>
                </button>
              ))}
            </div>
            <div className="setup-divider" />
            <div className="preferences-grid">
              <label className="toggle-option"><input type="checkbox" checked={autoRotate} onChange={(event) => setAutoRotate(event.target.checked)} /><span className="toggle-ui" /><span><strong>Rotate board after each move</strong><small>Show the active player from their side</small></span></label>
              <label className="toggle-option"><input type="checkbox" checked={passCue} onChange={(event) => setPassCue(event.target.checked)} /><span className="toggle-ui" /><span><strong>Pass-device cue</strong><small>A brief reminder when the turn changes</small></span></label>
            </div>
            <button className="primary-button setup-start" onClick={startLocalGame}>Start local game <span>→</span></button>
            <p className="privacy-note">Local games and player names stay in this browser. Nothing is uploaded.</p>
          </div>
        </section>
      )}

      {(screen === 'game' || screen === 'review') && (
        <section className="play-view">
          <div className="play-heading">
            <div><div className="eyebrow">{isReviewing ? 'GAME REVIEW' : mode === 'local' ? 'LOCAL MATCH' : 'PRIVATE ONLINE MATCH'}</div><h1>{isReviewing ? 'Relive the game.' : 'Stay in the moment.'}</h1></div>
            <div className="play-heading-actions">
              {mode === 'online' && <span className={`connection-pill ${onlineStatus === 'Connected' ? 'connected' : ''}`}><i />{onlineStatus}</span>}
              <button className="quiet-button" onClick={backToLobby}>← Lobby</button>
            </div>
          </div>

          {mode === 'online' && isHost && inviteLink && !result && (
            <div className="invite-banner"><div><strong>Your room is ready to share</strong><span>Send this private invite to one friend. The room accepts one opponent.</span></div><button className="copy-button" onClick={copyInvite}>{copyMessage || 'Copy invite link'} ↗</button></div>
          )}
          {mode === 'online' && onlineStatus === 'Waiting for player' && isHost && (
            <div className="waiting-banner"><span className="pulse-dot" /> Waiting for a friend to join. Keep this tab open.</div>
          )}
          {mode === 'online' && onlineStatus !== 'Connected' && !isHost && (
            <div className="waiting-banner">Connecting to the host room…</div>
          )}
          {mode === 'online' && <p className="online-disclaimer">Casual peer-hosted room · Untimed · The host validates moves in-browser. This is not a ranked or tamper-proof match.</p>}

          <div className="game-layout">
            <div className="board-column">
              <div className="player-strip opponent-strip">
                <div className={`player-avatar black-avatar ${game.turn() === 'b' && !result ? 'active-avatar' : ''}`}>♚</div>
                <div className="player-meta"><strong>{blackName}</strong><span>{mode === 'online' && !isHost ? 'YOU · BLACK' : 'BLACK'}</span></div>
                <div className={`clock ${game.turn() === 'b' && !result && isTimed ? 'clock-active' : ''}`}>{isTimed ? formatClock(clocks.b) : '— : —'}</div>
              </div>
              <div className={`board-frame theme-${boardTheme}`}>
                <div className="board-coordinate-rail rank-rail">{ranks.map((rank) => <span key={rank}>{rank}</span>)}</div>
                <div className="chessboard" role="grid" aria-label="Chessboard" aria-rowcount={8} aria-colcount={8}>
                  {ranks.map((rank, rowIndex) => files.map((file, colIndex) => {
                    const square = `${file}${rank}` as Square;
                    const piece = visibleGame.get(square);
                    const isLight = (colIndex + rowIndex) % 2 === 1;
                    const destination = selectedDestinations.get(square);
                    const isLast = visibleLastMove && (visibleLastMove.from === square || visibleLastMove.to === square);
                    const isChecked = checkedSquare === square && !isReviewing;
                    return (
                      <button
                        key={square}
                        type="button"
                        role="gridcell"
                        aria-label={`${square}${piece ? ` ${piece.color === 'w' ? 'white' : 'black'} ${PIECE_NAMES[piece.type]}` : ''}`}
                        className={`square ${isLight ? 'light-square' : 'dark-square'} ${selectedSquare === square && !isReviewing ? 'square-selected' : ''} ${isLast && !isReviewing ? 'square-last' : ''} ${isChecked ? 'square-check' : ''}`}
                        onClick={() => handleSquareClick(square)}
                        draggable={Boolean(piece && piece.color === game.turn() && canMoveOnline && !result && !isReviewing)}
                        onDragStart={(event) => {
                          if (!piece || piece.color !== game.turn() || !canMoveOnline || result || isReviewing) { event.preventDefault(); return; }
                          event.dataTransfer.setData('text/plain', square);
                          setSelectedSquare(square);
                        }}
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => {
                          event.preventDefault();
                          const from = event.dataTransfer.getData('text/plain') as Square;
                          if (from && from !== square) attemptMove(from, square);
                        }}
                        disabled={isReviewing || Boolean(result) || !canMoveOnline}
                      >
                        {colIndex === 0 && <span className="rank-label">{rank}</span>}
                        {rowIndex === 7 && <span className="file-label">{file}</span>}
                        {piece && <span className={`piece ${piece.color === 'w' ? 'white-piece' : 'black-piece'} ${selectedSquare === square ? 'piece-selected' : ''}`}>{BOARD_PIECES[piece.color][piece.type]}</span>}
                        {destination && !piece && <span className="legal-dot" />}
                        {destination && piece && <span className="legal-capture" />}
                      </button>
                    );
                  }))}
                </div>
                {pendingPromotion && (
                  <div className="promotion-overlay"><div className="promotion-card"><span className="card-kicker">PAWN PROMOTION</span><h3>Choose your piece</h3><div className="promotion-options">
                    {(['q', 'r', 'b', 'n'] as const).map((piece) => <button key={piece} className="promotion-piece" onClick={() => choosePromotion(piece)}><span>{BOARD_PIECES[pendingPromotion.color][piece]}</span><small>{PIECE_NAMES[piece]}</small></button>)}
                  </div></div></div>
                )}
                {result && !isReviewing && <div className="result-overlay"><div className="result-card"><span className="result-crown">♛</span><span className="card-kicker">MATCH COMPLETE</span><h2>{resultLabel(result)}</h2><p>{result.reason}</p><div className="result-buttons"><button className="primary-button" onClick={openReview}>Review game</button><button className="quiet-button" onClick={exportPgn}>Export PGN</button></div><button className="text-button" onClick={backToLobby}>Return to lobby</button></div></div>}
              </div>
              <div className="board-coordinate-bottom">{files.map((file) => <span key={file}>{file}</span>)}</div>
              {passCueLabel && <div className="pass-cue">{passCueLabel}<small>YOUR TURN</small></div>}
              <div className="player-strip bottom-player-strip">
                <div className={`player-avatar white-avatar ${game.turn() === 'w' && !result ? 'active-avatar' : ''}`}>♔</div>
                <div className="player-meta"><strong>{whiteName}</strong><span>{mode === 'online' && isHost ? 'YOU · WHITE' : 'WHITE'}</span></div>
                <div className={`clock ${game.turn() === 'w' && !result && isTimed ? 'clock-active' : ''}`}>{isTimed ? formatClock(clocks.w) : '— : —'}</div>
              </div>
              <div className="board-actions">
                <button className="board-action" onClick={() => { setAutoRotate(false); setBoardFlipped((value) => !value); }}>⟳ <span>Flip board</span></button>
                {mode === 'local' && <button className="board-action" onClick={() => setAutoRotate((value) => !value)}>{autoRotate ? '◉' : '○'} <span>{autoRotate ? 'Auto rotate on' : 'Auto rotate off'}</span></button>}
                <span className="turn-indicator"><i className={game.turn() === 'w' ? 'white-turn' : 'black-turn'} />{result ? 'Game over' : `${game.turn() === 'w' ? 'White' : 'Black'} to move`}</span>
              </div>
            </div>

            <aside className="game-sidebar">
              <div className="sidebar-card move-card">
                <div className="sidebar-title"><div><span className="card-kicker">THE MATCH</span><h3>{isReviewing ? 'Move review' : 'Move history'}</h3></div><span className="move-count">{historySans.length} PLY</span></div>
                {isReviewing && <div className="review-controls"><button onClick={() => playReviewPly(0)} disabled={currentPly === 0}>⏮</button><button onClick={() => playReviewPly(currentPly - 1)} disabled={currentPly === 0}>←</button><span>{currentPly} / {historySans.length}</span><button onClick={() => playReviewPly(currentPly + 1)} disabled={currentPly >= historySans.length}>→</button><button onClick={() => playReviewPly(historySans.length)} disabled={currentPly >= historySans.length}>⏭</button></div>}
                <div className="move-list" aria-label="Move history">
                  {historyRows.length === 0 ? <div className="move-empty"><span>♘</span><strong>The first move is yours.</strong><small>Choose a piece to see every legal destination.</small></div> : historyRows.map((row) => (
                    <div className="move-row" key={row.number}><span className="move-number">{row.number}.</span><button className={reviewPly === row.whitePly ? 'move-current' : ''} onClick={() => playReviewPly(row.whitePly ?? 0)}>{row.white}</button><button className={reviewPly === row.blackPly ? 'move-current' : ''} onClick={() => row.blackPly && playReviewPly(row.blackPly)}>{row.black ?? '·'}</button></div>
                  ))}
                </div>
                <div className="captured-section"><div><span className="captured-label">WHITE CAPTURED</span><div className="captured-pieces">{capturedByWhite.length ? capturedByWhite.map((piece, index) => <span key={`${piece.type}-${index}`}>{BOARD_PIECES.b[piece.type as PieceSymbol]}</span>) : <small>—</small>}</div></div><div><span className="captured-label">BLACK CAPTURED</span><div className="captured-pieces">{capturedByBlack.length ? capturedByBlack.map((piece, index) => <span key={`${piece.type}-${index}`}>{BOARD_PIECES.w[piece.type as PieceSymbol]}</span>) : <small>—</small>}</div></div></div>
              </div>

              {!isReviewing ? (
                <div className="sidebar-card actions-card">
                  <div className="sidebar-title"><div><span className="card-kicker">GAME CONTROL</span><h3>At the table</h3></div><span className="action-mark">✳</span></div>
                  {drawState === 'incoming' ? <div className="draw-request"><strong>Draw offered</strong><span>{mode === 'local' ? `Pass the device to ${game.turn() === 'w' ? blackName : whiteName} to accept or decline.` : 'Both players must agree to end in a draw.'}</span><div><button className="accept-button" onClick={acceptDraw}>Accept draw</button><button className="decline-button" onClick={declineDraw}>Decline</button></div></div> : drawState === 'offered' ? <div className="draw-request"><strong>Draw offer sent</strong><span>Waiting for the other player.</span><button className="decline-button" onClick={() => { setDrawState('none'); if (mode === 'online') connectionRef.current?.send({ type: 'draw-decline' }); }}>Cancel offer</button></div> : null}
                  <div className="action-grid"><button className="action-tile" onClick={offerDraw} disabled={Boolean(result) || (mode === 'online' && onlineStatus !== 'Connected')}><span>½</span><strong>Offer draw</strong></button><button className="action-tile" onClick={exportPgn}><span>⇩</span><strong>Export PGN</strong></button><button className="action-tile" onClick={resign} disabled={Boolean(result) || (mode === 'online' && onlineStatus !== 'Connected')}><span>⚑</span><strong>Resign</strong></button><button className="action-tile" onClick={() => setShowSettings((value) => !value)}><span>⚙</span><strong>Settings</strong></button></div>
                  {claimableDraw && <button className="claim-button" onClick={() => finishGame({ winner: null, reason: game.isThreefoldRepetition() ? 'Draw claimed by threefold repetition' : 'Draw claimed by fifty-move rule' })}>Claim available draw</button>}
                  {mode === 'local' && <p className="local-storage-note">Autosaved on this device · No online account or cloud record</p>}
                  {mode === 'online' && <p className="local-storage-note">Private casual room · No ratings or public matchmaking</p>}
                </div>
              ) : (
                <div className="sidebar-card analysis-card"><span className="card-kicker">POST-GAME</span><h3>Review the decisions.</h3><p>Step through the move list to inspect each position. Engine evaluations are not enabled, so no move grades or analysis scores are fabricated.</p><button className="primary-button" onClick={returnToLiveBoard}>Back to result</button><button className="quiet-button full-width" onClick={exportPgn}>Download PGN</button></div>
              )}
            </aside>
          </div>
          {isReviewing && <div className="review-footer"><span>REVIEW POSITION {currentPly} OF {historySans.length}</span><button className="quiet-button" onClick={returnToLiveBoard}>Return to game result</button></div>}
          {mode === 'online' && isHost && roomId && <p className="room-code-footnote">ROOM ID <code>{roomId}</code> · Share only with the person you want to play.</p>}
        </section>
      )}

      {toast && <div className="toast-message" role="status">{toast}</div>}
    </main>
  );
}

export default App;
