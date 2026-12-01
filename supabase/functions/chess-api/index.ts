import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { Chess } from "npm:chess.js@1.4.0";

const URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}
function fail(message: string, status = 400) {
  return reply({ error: message }, status);
}
function roomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}
function cleanName(value: unknown, max = 24) {
  return String(value ?? "").trim().replace(/[<>]/g, "").slice(0, max);
}
function timeControl(value: unknown) {
  const allowed: Record<string, [number, number]> = {
    "1+0": [60_000, 0], "1+1": [60_000, 1_000],
    "3+0": [180_000, 0], "3+2": [180_000, 2_000],
    "5+0": [300_000, 0], "5+3": [300_000, 3_000],
    "10+0": [600_000, 0], "10+5": [600_000, 5_000],
    "15+10": [900_000, 10_000],
  };
  return typeof value === "string" && allowed[value] ? { id: value, base: allowed[value][0], inc: allowed[value][1] } : { id: "untimed", base: 0, inc: 0 };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Use POST for Chess actions.", 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return fail("Sign in to your Chess account first.", 401);

  const authClient = createClient(URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } },
  });
  const { data: authData, error: authError } = await authClient.auth.getUser();
  const user = authData?.user;
  if (authError || !user) return fail("Your Chess session has expired. Sign in again.", 401);

  const admin = createClient(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });

  try {
    const body = await req.json();
    const action = String(body.action ?? "");

    const getProfile = async () => {
      const { data, error } = await admin.from("chess_accounts").select("*").eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      return data;
    };

    const loadGame = async (id: string) => {
      const { data, error } = await admin.from("chess_games")
        .select("*, white_profile:chess_accounts!chess_games_white_user_fkey(username,display_name), black_profile:chess_accounts!chess_games_black_user_fkey(username,display_name)")
        .eq("id", id).maybeSingle();
      if (error) throw error;
      if (!data || (data.white_user !== user.id && data.black_user !== user.id)) return null;
      return data;
    };

    if (action === "profile.create") {
      const username = String(body.username ?? "").trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return fail("Username must be 3–20 characters: letters, numbers, or underscores.");
      const existing = await getProfile();
      if (existing) return reply({ profile: existing });
      const { data, error } = await admin.from("chess_accounts").insert({
        user_id: user.id, username, display_name: cleanName(body.display_name) || username,
      }).select("*").single();
      if (error) {
        if (error.code === "23505") return fail("That Chess username is already taken.", 409);
        throw error;
      }
      return reply({ profile: data });
    }

    if (action === "profile.get") {
      const profile = await getProfile();
      return reply({ profile });
    }

    const profile = await getProfile();
    if (!profile) return fail("Create your Chess username before playing online.", 409);

    if (action === "room.create") {
      const tc = timeControl(body.time_control);
      let created: any = null;
      for (let attempt = 0; attempt < 5 && !created; attempt++) {
        const code = roomCode();
        const { data, error } = await admin.from("chess_games").insert({
          room_code: code, white_user: user.id, status: "waiting",
          base_time_ms: tc.base, increment_ms: tc.inc,
          white_remaining_ms: tc.base, black_remaining_ms: tc.base,
        }).select("id").single();
        if (!error) created = data;
        else if (error.code !== "23505") throw error;
      }
      if (!created) return fail("Could not reserve a room code. Try again.", 503);
      const game = await loadGame(created.id);
      return reply({ game });
    }

    if (action === "room.join") {
      const code = String(body.room_code ?? "").trim().toUpperCase();
      if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) return fail("Enter a valid six-character room code.");
      const { data: found, error } = await admin.from("chess_games").select("id,white_user,black_user,status,version")
        .eq("room_code", code).maybeSingle();
      if (error) throw error;
      if (!found) return fail("That room does not exist. Check the code.", 404);
      if (found.white_user === user.id || found.black_user === user.id) {
        const game = await loadGame(found.id);
        return reply({ game });
      }
      if (found.status !== "waiting" || found.black_user) return fail("That room already has two players.", 409);
      const { data, error: joinError } = await admin.from("chess_games")
        .update({ black_user: user.id, status: "active", clock_started_at: new Date().toISOString(), version: found.version + 1, updated_at: new Date().toISOString() })
        .eq("id", found.id).eq("status", "waiting").is("black_user", null).eq("version", found.version)
        .select("id").maybeSingle();
      if (joinError) throw joinError;
      if (!data) return fail("Someone else joined this room first. Ask for a new room code.", 409);
      return reply({ game: await loadGame(found.id) });
    }

    if (action === "game.get") {
      const game = await loadGame(String(body.game_id ?? ""));
      return game ? reply({ game }) : fail("Game not found or you are not a player.", 404);
    }

    if (action === "game.move") {
      const gameId = String(body.game_id ?? "");
      const from = String(body.from ?? "");
      const to = String(body.to ?? "");
      const promotion = body.promotion ? String(body.promotion) : undefined;
      if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to) || (promotion && !["q","r","b","n"].includes(promotion))) return fail("Invalid move format.");
      const game = await loadGame(gameId);
      if (!game || game.status !== "active") return fail("This game is not active.", 409);
      const side = game.white_user === user.id ? "w" : game.black_user === user.id ? "b" : null;
      if (!side || side !== game.side_to_move) return fail("It is not your turn.", 403);

      const now = Date.now();
      let whiteMs = Number(game.white_remaining_ms);
      let blackMs = Number(game.black_remaining_ms);
      if (Number(game.base_time_ms) > 0 && game.clock_started_at) {
        const elapsed = Math.max(0, now - new Date(game.clock_started_at).getTime());
        if (side === "w") whiteMs -= elapsed; else blackMs -= elapsed;
        if ((side === "w" ? whiteMs : blackMs) <= 0) {
          const timeoutResult = side === "w" ? "0-1" : "1-0";
          const { error: timeoutError } = await admin.from("chess_games")
            .update({ status: "completed", result: timeoutResult, result_reason: "Time expired", clock_started_at: null, version: game.version + 1, updated_at: new Date(now).toISOString() })
            .eq("id", game.id).eq("version", game.version).eq("status", "active");
          if (timeoutError) throw timeoutError;
          return reply({ game: await loadGame(game.id) });
        }
      }

      const chess = new Chess();
      if (game.pgn && String(game.pgn).trim()) chess.loadPgn(game.pgn);
      else chess.load(game.current_fen);
      let played: any;
      try {
        played = chess.move({ from, to, ...(promotion ? { promotion } : {}) });
      } catch {
        return fail("Illegal move. The server rejected it.", 422);
      }
      if (Number(game.base_time_ms) > 0) {
        if (side === "w") whiteMs += Number(game.increment_ms); else blackMs += Number(game.increment_ms);
      }
      let result: string | null = null;
      let reason: string | null = null;
      if (chess.isCheckmate()) {
        result = side === "w" ? "1-0" : "0-1";
        reason = "Checkmate";
      } else if (chess.isDraw()) {
        result = "1/2-1/2";
        reason = chess.isStalemate() ? "Stalemate" : chess.isInsufficientMaterial() ? "Insufficient material" : "Draw by chess rules";
      }
      const nextStatus = result ? "completed" : "active";
      const idempotency = /^[0-9a-f-]{36}$/i.test(String(body.idempotency_key ?? "")) ? String(body.idempotency_key) : crypto.randomUUID();
      const { data: committed, error: commitError } = await admin.rpc("chess_commit_move", {
        p_game_id: game.id,
        p_expected_version: game.version,
        p_actor_id: user.id,
        p_uci: played.from + played.to + (played.promotion ?? ""),
        p_san: played.san,
        p_fen_after: chess.fen(),
        p_pgn_after: chess.pgn(),
        p_next_turn: chess.turn(),
        p_white_remaining_ms: Math.max(0, whiteMs),
        p_black_remaining_ms: Math.max(0, blackMs),
        p_status: nextStatus,
        p_result: result,
        p_result_reason: reason,
        p_idempotency_key: idempotency,
      });
      if (commitError) return fail(commitError.code === "40001" ? "The board updated elsewhere. Syncing the latest position." : "Move could not be saved. Please retry.", 409);
      return reply({ committed, game: await loadGame(game.id) });
    }

    if (action === "game.draw_offer") {
      const game = await loadGame(String(body.game_id ?? ""));
      if (!game || game.status !== "active") return fail("This game is not active.", 409);
      if (game.draw_offered_by && game.draw_offered_by !== user.id) return fail("Your opponent has offered a draw. Accept or decline it.", 409);
      const { error } = await admin.from("chess_games").update({ draw_offered_by: user.id, updated_at: new Date().toISOString() })
        .eq("id", game.id).eq("version", game.version).eq("status", "active");
      if (error) throw error;
      return reply({ game: await loadGame(game.id) });
    }

    if (action === "game.draw_response") {
      const game = await loadGame(String(body.game_id ?? ""));
      if (!game || game.status !== "active" || !game.draw_offered_by || game.draw_offered_by === user.id) return fail("There is no opponent draw offer to answer.", 409);
      const accepted = body.accept === true;
      const { error } = await admin.from("chess_games").update({
        draw_offered_by: null,
        ...(accepted ? { status: "completed", result: "1/2-1/2", result_reason: "Draw by agreement", clock_started_at: null } : {}),
        version: game.version + 1, updated_at: new Date().toISOString(),
      }).eq("id", game.id).eq("version", game.version).eq("status", "active");
      if (error) throw error;
      return reply({ game: await loadGame(game.id) });
    }


    if (action === "game.timeout") {
      const game = await loadGame(String(body.game_id ?? ""));
      if (!game || game.status !== "active" || Number(game.base_time_ms) <= 0 || !game.clock_started_at) {
        return fail("This game has no running clock.", 409);
      }
      const now = Date.now();
      const elapsed = Math.max(0, now - new Date(game.clock_started_at).getTime());
      const side = game.side_to_move;
      const whiteMs = Number(game.white_remaining_ms) - (side === "w" ? elapsed : 0);
      const blackMs = Number(game.black_remaining_ms) - (side === "b" ? elapsed : 0);
      if ((side === "w" ? whiteMs : blackMs) > 0) return fail("The clock has not expired yet.", 409);
      const result = side === "w" ? "0-1" : "1-0";
      const { data, error } = await admin.from("chess_games").update({
        status: "completed", result, result_reason: "Time expired",
        white_remaining_ms: Math.max(0, whiteMs), black_remaining_ms: Math.max(0, blackMs),
        clock_started_at: null, version: game.version + 1, updated_at: new Date(now).toISOString(),
      }).eq("id", game.id).eq("version", game.version).eq("status", "active").select("id").maybeSingle();
      if (error) throw error;
      if (!data) return fail("The game state changed. Refresh the board.", 409);
      return reply({ game: await loadGame(game.id) });
    }


    if (action === "game.claim_draw") {
      const game = await loadGame(String(body.game_id ?? ""));
      if (!game || game.status !== "active") return fail("This game is not active.", 409);
      const chess = new Chess();
      if (game.pgn && String(game.pgn).trim()) chess.loadPgn(game.pgn);
      else chess.load(game.current_fen);
      const halfmove = Number(chess.fen().split(" ")[4] ?? 0);
      if (!chess.isThreefoldRepetition() && halfmove < 100) return fail("A draw cannot be claimed in this position.", 409);
      const reason = chess.isThreefoldRepetition() ? "Draw claimed — threefold repetition" : "Draw claimed — fifty-move rule";
      const { data, error } = await admin.from("chess_games").update({
        status: "completed", result: "1/2-1/2", result_reason: reason, clock_started_at: null,
        draw_offered_by: null, version: game.version + 1, updated_at: new Date().toISOString(),
      }).eq("id", game.id).eq("version", game.version).eq("status", "active").select("id").maybeSingle();
      if (error) throw error;
      if (!data) return fail("The game changed. Sync the latest position.", 409);
      return reply({ game: await loadGame(game.id) });
    }

    if (action === "game.resign") {
      const game = await loadGame(String(body.game_id ?? ""));
      if (!game || game.status !== "active") return fail("This game is not active.", 409);
      const result = game.white_user === user.id ? "0-1" : "1-0";
      const { data, error } = await admin.from("chess_games").update({
        status: "completed", result, result_reason: "Player resigned", clock_started_at: null,
        version: game.version + 1, updated_at: new Date().toISOString(),
      }).eq("id", game.id).eq("version", game.version).eq("status", "active").select("id").maybeSingle();
      if (error) throw error;
      if (!data) return fail("The game has already changed. Refresh the board.", 409);
      return reply({ game: await loadGame(game.id) });
    }

    if (action === "matchmaking.join") {
      const tc = timeControl(body.time_control);
      if (tc.id === "untimed") return fail("Choose a clock for Quick Match.");
      const { data, error } = await admin.rpc("chess_matchmake", {
        p_user_id: user.id, p_time_control: tc.id,
        p_base_time_ms: tc.base, p_increment_ms: tc.inc,
      });
      if (error) throw error;
      if (data.status === "matched" && data.game_id) return reply({ status: "matched", game: await loadGame(data.game_id) });
      return reply({ status: "waiting" });
    }

    if (action === "matchmaking.status") {
      const { data: queue, error } = await admin.from("chess_matchmaking_queue").select("game_id").eq("user_id", user.id).maybeSingle();
      if (error) throw error;
      if (!queue) return reply({ status: "cancelled" });
      if (!queue.game_id) return reply({ status: "waiting" });
      await admin.from("chess_matchmaking_queue").delete().eq("user_id", user.id);
      const game = await loadGame(queue.game_id);
      return game ? reply({ status: "matched", game }) : fail("The matched game is no longer available.", 409);
    }

    if (action === "matchmaking.cancel") {
      const { error } = await admin.from("chess_matchmaking_queue").delete().eq("user_id", user.id);
      if (error) throw error;
      return reply({ status: "cancelled" });
    }

    return fail("Unknown Chess action.", 404);
  } catch (error) {
    console.error("chess-api error", error);
    return fail("A server error occurred. Please retry.", 500);
  }
});
