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
        // Only restore invitations that are still pending or actively joined.
        if (parsed.status !== "invited" && parsed.status !== "joined") return;
        room = parsed;
    } catch { /* ignore corrupt data */ }
}

function emit() {
    persistRoom();
    listeners.forEach(listener => listener());
}
// ... rest of original file continues unchanged except the getListeningRoom and respondToListeningInvitation updates ...
export function getListeningRoom(): ListeningRoom | null {
    if (!room) tryRestoreRoom();
    if (!room) return null;
    if (room.identityId !== getCurrentIdentityId()) { stopAccounting(); room = null; persistRoom(); return null; }
    if (!room.isGroup && !canCurrentIdentityInteract(room.characterId)) { stopAccounting(); room = null; persistRoom(); return null; }
    return room;
}
// ... and the rehydrateRoomFromInvite function is present ...
