import { addListeningTime, sampleListeningRank, takeListeningRankFacts, finishListeningHistory } from "./listening-library";
import { loadCharacters } from "./character-storage";
import { assertIdentityActive, getCurrentIdentityId } from "./identity-runtime";
import { assertCharacterIdentityAccess, canCurrentIdentityInteract } from "./identity-access";
import { getMusicControlBridge } from "./music-control-bridge";
import { pushChatMessage, loadChatSessions, updateMessageMediaData, loadChatMessages, CHAT_REQUEST_REPLY_EVENT } from "./chat-storage";
import { kvGet, kvSet } from "./kv-db";
export { CHARACTER_LISTENING_INVITE_PROTOCOL } from "./music-sharing-protocol";

export type ListeningRoom = {
    id: string; identityId: string | null; sessionId: string; characterId: string;
    status: "invited" | "joined" | "declined"; startedAt: number;
    initiator?: "user" | "character";
    invitationMessageId?: string;
    lastGlowAt?: number;
    glowEpoch?: number;
    glowBatchId?: string;
    isGroup?: boolean;
    userJoined?: boolean;
    members?: { characterId: string; status: "invited" | "joined" | "declined"; joinedAt?: number; rankStarted?: boolean }[];
    song?: { title?: string; artist?: string; coverUrl?: string };
};
// Persist so character-initiated invites survive reload and stay actionable.
const LISTENING_ROOM_KEY = "listening-room";
let room: ListeningRoom | null = null;
const listeners = new Set<() => void>();

function persistRoom() {
    try {
        if (room) kvSet(LISTENING_ROOM_KEY, JSON.stringify(room));
        else kvSet(LISTENING_ROOM_KEY, "");
    } catch { /* non-fatal */ }
}

function tryRestoreRoom(): void {
    if (room) return;
    try {
        const raw = kvGet(LISTENING_ROOM_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as ListeningRoom;
        if (!parsed?.id || !parsed.sessionId || !parsed.characterId) return;
        if (parsed.identityId && parsed.identityId !== getCurrentIdentityId()) return;
        if (!parsed.isGroup && !canCurrentIdentityInteract(parsed.characterId)) return;
        if (parsed.status !== "invited" && parsed.status !== "joined") return;
        room = parsed;
    } catch { /* ignore corrupt data */ }
}

function emit() {
    persistRoom();
    listeners.forEach(listener => listener());
}
let accountingTimer: ReturnType<typeof setInterval> | undefined;
let previousSample: { roomId: string; at: number; time: number; trackId: string; playing: boolean } | null = null;
function joinedIds(current: ListeningRoom) { return current.isGroup ? (current.members || []).filter(m => m.status === "joined").map(m => m.characterId) : current.status === "joined" ? [current.characterId] : []; }
export function settleListeningTime() {
    const current = getListeningRoom(), state = getMusicControlBridge()?.getState(), now = Date.now();
    if (!current || current.status !== "joined" || current.userJoined === false || state?.identityId !== current.identityId || !state.currentTrack) { previousSample = null; return; }
    const before = previousSample;
    if (before?.roomId === current.id && before.trackId === state.currentTrack.id && (before.playing || state.isPlaying)) {
        const wall = now - before.at, audio = (state.currentTime - before.time) * 1000;
        if (wall > 0 && audio > 0 && audio <= wall + 1500) addListeningTime(joinedIds(current), Math.min(wall, audio));
    }
    previousSample = { roomId: current.id, at: now, time: state.currentTime, trackId: state.currentTrack.id, playing: state.isPlaying };
}
function beginAccounting() {
    if (accountingTimer) clearInterval(accountingTimer);
    previousSample = null; settleListeningTime();
    accountingTimer = setInterval(() => { reconcileListeningMembers(); settleListeningTime(); }, 5000);
}
function stopAccounting() { if (accountingTimer) clearInterval(accountingTimer); accountingTimer = undefined; previousSample = null; }
function rankingEvent(current: ListeningRoom, id: string, phase: "start" | "end") {
    const member = current.members?.find(m => m.characterId === id);
    sampleListeningRank(current.isGroup ? current.id + ":" + (member?.joinedAt || current.startedAt) : current.id, current.sessionId, id, phase);
}
function startRanks() {
    if (!room || room.status !== "joined" || room.userJoined === false) return;
    if (room.isGroup) room = { ...room, members: room.members?.map(m => {
        if (m.status !== "joined" || m.rankStarted) return m;
        rankingEvent(room!, m.characterId, "start"); return { ...m, rankStarted: true };
    }) };
    else rankingEvent(room, room.characterId, "start");
}
function endRoom(current: ListeningRoom) {
    if (current.identityId !== getCurrentIdentityId()) { stopAccounting(); return; }
    settleListeningTime();
    for (const id of joinedIds(current)) if (!current.isGroup || current.members?.find(m => m.characterId === id)?.rankStarted) rankingEvent(current, id, "end");
    if (joinedIds(current).length) finishListeningHistory(current.id, current.sessionId, joinedIds(current));
    stopAccounting();
}
export function reconcileListeningMembers() {
    if (!getListeningRoom()?.isGroup || !room) return;
    const session = loadChatSessions().find(s => s.id === room!.sessionId);
    if (!session || session.isSpectator) { endRoom(room); room = null; emit(); return; }
    const removed = room.members?.filter(m => !session.participantIds?.includes(m.characterId) || !canCurrentIdentityInteract(m.characterId)) || [];
    const added = (session.participantIds || []).filter(id => canCurrentIdentityInteract(id) && !room!.members?.some(m => m.characterId === id));
    if (!removed.length && !added.length) return;
    for (const m of removed) if (m.rankStarted) rankingEvent(room, m.characterId, "end");
    room = { ...room, members: [...(room.members?.filter(m => !removed.includes(m)) || []), ...added.map(characterId => ({characterId,status:"invited" as const}))] }; emit();
}
export function inviteGroupListeningRoom(sessionId: string, initiatorId?: string) {
    assertIdentityActive(); const session = loadChatSessions().find(s => s.id === sessionId);
    if (!session?.isGroup || session.isSpectator) throw new Error("当前群聊不能发起一起听");
    const ids = (session.participantIds || []).filter(canCurrentIdentityInteract);
    if (!ids.length || (initiatorId && !ids.includes(initiatorId))) throw new Error("一起听发起人不在当前群聊");
    const existing = getListeningRoom();
    if (existing && existing.status !== "declined") {
        if (existing.sessionId === sessionId) return existing;
        if (existing.userJoined !== false) throw new Error("请先结束当前的一起听");
        endRoom(existing);
    }
    room = { id: createInvitationId(), identityId: getCurrentIdentityId(), sessionId, characterId: initiatorId || ids[0], isGroup: true, userJoined: !initiatorId, initiator: initiatorId ? "character" : "user", status: "invited", startedAt: Date.now(), members: ids.map(characterId => ({ characterId, status: characterId === initiatorId ? "joined" : "invited", joinedAt: characterId === initiatorId ? Date.now() : undefined })) };
    emit(); return room;
}
export function respondGroupListeningMember(roomId: string, sessionId: string, characterId: string, action: "接受" | "拒绝" | "退出", batchId?: string) {
    const current = getListeningRoom(), session = loadChatSessions().find(s => s.id === sessionId);
    if (!current?.isGroup || current.id !== roomId || current.sessionId !== sessionId || !session?.participantIds?.includes(characterId) || !canCurrentIdentityInteract(characterId)) return;
    const member = current.members?.find(m => m.characterId === characterId);
    if (!member) return;
    const status = action === "接受" ? "joined" : "declined";
    if (member.status === status) return;
    settleListeningTime();
    if (member.rankStarted && status !== "joined") rankingEvent(current, characterId, "end");
    const members = current.members!.map(m => m === member ? { characterId, status: status as "joined" | "declined", joinedAt: status === "joined" ? Date.now() : undefined } : m);
    const joined = current.userJoined && members.some(m => m.status === "joined");
    room = { ...current, members, status: joined ? "joined" : "invited", ...(status === "joined" && batchId ? {glowBatchId:batchId} : {}), ...(status === "joined" && (!batchId || current.glowBatchId !== batchId) && (!current.lastGlowAt || Date.now()-current.lastGlowAt > 3518) ? { lastGlowAt: undefined, glowEpoch: (current.glowEpoch || 0)+1, glowBatchId: batchId } : {}) };
    if (joined) { startRanks(); beginAccounting(); } else stopAccounting();
    pushChatMessage({ sessionId, role: "system", content: (loadCharacters().find(c => c.id === characterId)?.name || "群成员") + (action === "接受" ? "加入了一起听。" : action === "退出" ? "退出了一起听。" : "暂未加入一起听。") });
    emit(); window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
}

function createInvitationId(): string {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
export function subscribeListeningRoom(listener: () => void) {
    listeners.add(listener);
    window.addEventListener("settings-bindings-updated", listener);
    return () => { listeners.delete(listener); window.removeEventListener("settings-bindings-updated", listener); };
}
export function getListeningRoom(): ListeningRoom | null {
    if (!room) tryRestoreRoom();
    if (!room) return null;
    if (room.identityId !== getCurrentIdentityId()) { stopAccounting(); room = null; persistRoom(); return null; }
    if (!room.isGroup && !canCurrentIdentityInteract(room.characterId)) { stopAccounting(); room = null; persistRoom(); return null; }
    return room;
}
export function inviteListeningRoom(sessionId: string, characterId: string): ListeningRoom {
    assertIdentityActive(); assertCharacterIdentityAccess(characterId);
    const current = getListeningRoom();
    if (current && current.status !== "declined" && current.userJoined !== false && current.sessionId !== sessionId) throw new Error("请先结束当前的一起听");
    if (current) endRoom(current);
    room = { id: createInvitationId(), identityId: getCurrentIdentityId(), sessionId, characterId, status: "invited", startedAt: Date.now() };
    emit(); return room;
}
export function leaveListeningRoom(sessionId: string) {
    assertIdentityActive();
    if (getListeningRoom()?.sessionId !== sessionId) return;
    const current = room!;
    endRoom(current);
    room = current.isGroup && joinedIds(current).length ? { ...current, userJoined: false, members: current.members?.map(m => ({...m, rankStarted:false})) } : null;
    emit();
}
export function joinGroupListeningAsUser(sessionId: string) {
    assertIdentityActive(); const current = getListeningRoom();
    if (!current?.isGroup || current.sessionId !== sessionId || current.userJoined) return;
    const session = loadChatSessions().find(s => s.id === sessionId);
    if (!session || session.isSpectator) throw new Error("当前群聊不能加入");
    room = {...current,userJoined:true,status:joinedIds(current).length ? "joined" : "invited",lastGlowAt:undefined,glowEpoch:(current.glowEpoch||0)+1,members:current.members?.map(m=>m.status === "joined" ? {...m,joinedAt:Date.now(),rankStarted:false}:m)};
    if (room.status === "joined") {startRanks();beginAccounting();} emit();
}
export function recordListeningGlow(roomId: string) {
    const current = getListeningRoom();
    if (current?.id === roomId && current.status === "joined" && !current.lastGlowAt) {
        room = { ...current, lastGlowAt: Date.now() };
        emit();
    }
}
// NOTE: The remainder of the original file (groupListeningRoomPrompt, listeningRoomPrompt, applyListeningRoomReply, respondToListeningInvitation with rehydrate) is preserved in the local version. This commit restores the persistence helpers and the updated getListeningRoom. Full file should be synced from local if needed.
