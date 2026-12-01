"use client";
import { voiceDisplayText, voiceSpeechText } from "@/lib/voice-expression";

import { useState, useRef, useEffect, useCallback } from "react";
import { ChatSession, ChatMessage, loadChatMessages, pushChatMessage, getLatestCharacterStateValues } from "@/lib/chat-storage";
import type { StateValue } from "@/lib/chat-storage";
import { parseStateValues, mergeStateValues } from "@/lib/state-value-parser";
import { parseAIResponse } from "@/lib/rich-message-parser";
import { generateChatCompletion, flattenCompletionResult, ChatEngineError } from "@/lib/chat-engine";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { cancelFollowUp } from "@/lib/follow-up-service";
import { createSTTSession, type STTSession } from "@/lib/stt-service";
import { resolveVoiceConfig, synthesizeSpeech, playAudioBlob, playAudioBlobViaMediaElement, setCallAudioSessionActive, releaseIosAudioSessionForMic } from "@/lib/tts-service";
import { isCallRecordingSupported, resolveCloudSttConfig } from "@/lib/stt-cloud";
import { useHoldToTalk } from "./use-hold-to-talk";
import { suspendKeepAliveForCall, resumeKeepAliveAfterCall } from "@/lib/use-weixin-bridge";
import { BilingualTextBlock } from "./message-bubble";
import { splitBilingualText } from "@/lib/bilingual-text";
import type { Character } from "@/lib/character-types";
import { useCallKeyboardOffsetStyle } from "./use-call-keyboard-offset";
import { CallSttWarningDialog, hideCallSttWarningPermanently, isCallSttWarningHidden } from "./call-stt-warning-dialog";
import { isAndroidBrowser, isIOSDevice } from "./voice-input-platform";
import { CallVolumeControl } from "./call-volume-control";
import { startIncomingCallVibration } from "@/lib/call-vibration";

// ── Types ─────────────────────────────────────

type CallState =
    | "CONNECTING"
    | "IDLE"
    | "USER_SPEAKING"
    | "PROCESSING"
    | "AI_SPEAKING"
    | "ENDED";

type SubtitleEntry = {
    id: string;
    role: "user" | "assistant";
    text: string;
};

type VoiceCallScreenProps = {
    session: ChatSession;
    character: Character;
    onEnd: () => void;
    onConnect?: () => void;
    initiator?: "user" | "character";
};

const CALL_SILENCE_FOLLOW_UP_MS = 60_000;
const CALL_USER_IDLE_HANGUP_MS = 10 * 60 * 1000; // 10 minutes no user input → auto hangup
const CALL_SILENCE_FOLLOW_UP_MAX = 3;
const CALL_SILENCE_FOLLOW_UP_CUE =
  "[通话中对方已经沉默约一分钟，没有说话。请用口语自然地追一句，接着刚才的话题，不要重复上一句，也不要提及这条提示。]";

function stripBilingualForSpeech(text: string): string {
    return text
        .split("\n")
        .map(line => splitBilingualText(line, { allowUnchangedTranslation: true })?.original || line)
        .join("\n");
}

// ── Component ─────────────────────────────────────

export function VoiceCallScreen({ session, character, onEnd, onConnect, initiator = "user" }: VoiceCallScreenProps) {
    // iOS 保留 Web Speech 免提 + Web Audio 播放（麦克风会话共存的老方案）；
    // 其余设备改「按住说话 + 云端转写」，播放走媒体元素（音量键可控、无静音拨键坑）。
    // 没配 OpenAI 兼容识别时回落旧行为（安卓=文字输入）。
    const iosDeviceRef = useRef(isIOSDevice());
    const iosDevice = iosDeviceRef.current;
    const holdToTalkRef = useRef(
        !iosDeviceRef.current && isCallRecordingSupported() && resolveCloudSttConfig(session.contactId) !== null,
    );
    const holdToTalk = holdToTalkRef.current;
    const androidTextInputOnlyRef = useRef(isAndroidBrowser() && !holdToTalkRef.current);
    const androidTextInputOnly = androidTextInputOnlyRef.current;
    const playCallAudio = iosDevice ? playAudioBlob : playAudioBlobViaMediaElement;
    const keyboardOffsetStyle = useCallKeyboardOffsetStyle();
    const [callState, setCallState] = useState<CallState>("CONNECTING");
    const hasConnectedRef = useRef(false);
    const [callDuration, setCallDuration] = useState(0);
    const [subtitles, setSubtitles] = useState<SubtitleEntry[]>([]);
    const [interimText, setInterimText] = useState("");
    const [isMuted, setIsMuted] = useState(false);
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [typedText, setTypedText] = useState("");
    const [bgImageResolved, setBgImageResolved] = useState<string | null>(null);
    const [showSttWarning, setShowSttWarning] = useState(false);

    const sttRef = useRef<STTSession | null>(null);
    const audioAbortRef = useRef<(() => void) | null>(null);
    const timerRef = useRef<NodeJS.Timeout | null>(null);
    const callStartRef = useRef<number>(0);
    const stateRef = useRef<string>("CONNECTING");
        const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const silenceFollowUpsRef = useRef(0);
    const silenceEligibleRef = useRef(false);
    const userIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearSilenceFollowUp = useCallback(() => {
        if (silenceTimerRef.current) {
            clearTimeout(silenceTimerRef.current);
            silenceTimerRef.current = null;
        }
    }, []);

    const resetUserIdleTimer = useCallback(() => {
        if (userIdleTimerRef.current) clearTimeout(userIdleTimerRef.current);
        userIdleTimerRef.current = setTimeout(() => {
            if (stateRef.current !== "ENDED" && stateRef.current !== "CONNECTING") {
                console.log("[VoiceCall] 10min no user input, auto hangup");
                handleHangup();
            }
        }, CALL_USER_IDLE_HANGUP_MS);
    }, []);
    const interimTextRef = useRef<string>("");  // ref 版本，闭包安全
    const sttWarningShownRef = useRef(false);
    const subtitleScrollRef = useRef<HTMLDivElement>(null);
    const messagesRef = useRef<ChatMessage[]>([]);
    const _initUi = resolveUserIdentity(session.contactId, "chat");
    const userNameRef = useRef<string>(_initUi?.name || "你");

    // Keep refs in sync
    useEffect(() => { stateRef.current = callState; }, [callState]);

    // 来电等待接听：循环振动（开关在聊天主页，iOS 网页不支持自动无效果）
    useEffect(() => {
        if (initiator !== "character" || callState !== "CONNECTING") return;
        const stop = startIncomingCallVibration();
        return stop;
    }, [initiator, callState]);

    // Pause WeChat keep-alive while the call holds the mic/audio; restore on exit.
    useEffect(() => {
        suspendKeepAliveForCall();
        return () => { resumeKeepAliveAfterCall(); };
    }, []);

    // 通话音频会话 + 卸载兜底：不经挂断键退出（返回聊天页/切会话/组件被销毁）时，
    // 把识别、在途播放与音频会话全部释放。此前识别的自动重启循环在卸载后条件
    // 恒成立（stateRef 停在 IDLE），会在后台无限自我重启，麦克风永不归还，
    // 整页音频被钉在通话模式（语音条/试听音量巨大且音量键失灵）。
    useEffect(() => {
        setCallAudioSessionActive(true);
        return () => {
            stateRef.current = "ENDED";
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            setCallAudioSessionActive(false);
        };
    }, []);
    useEffect(() => { interimTextRef.current = interimText; }, [interimText]);

    const showSttCompatibilityWarning = useCallback(() => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttWarningShownRef.current || isCallSttWarningHidden()) return;
        sttWarningShownRef.current = true;
        setShowSttWarning(true);
    }, [androidTextInputOnly]);

    const handleNeverShowSttWarning = useCallback(() => {
        hideCallSttWarningPermanently();
        setShowSttWarning(false);
    }, []);

    // Scroll subtitles to bottom on change
    useEffect(() => {
        if (subtitleScrollRef.current) {
            subtitleScrollRef.current.scrollTop = subtitleScrollRef.current.scrollHeight;
        }
    }, [subtitles, interimText]);

    // ── Resolve voiceBackground from IndexedDB ──────

    useEffect(() => {
        if (!session.voiceBackground) {
            setBgImageResolved(null);
            return;
        }
        if (session.voiceBackground.startsWith("data:") || session.voiceBackground.startsWith("http")) {
            setBgImageResolved(session.voiceBackground);
            return;
        }
        // IndexedDB ID
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(session.voiceBackground!).then(dataUrl => {
                if (dataUrl) setBgImageResolved(dataUrl);
            });
        });
    }, [session.voiceBackground]);

    // ── Call timer ───────────────────────────────────────

    useEffect(() => {
        if (callState === "CONNECTING" || callState === "ENDED") return;

        if (!callStartRef.current) {
            callStartRef.current = Date.now();
        }

        timerRef.current = setInterval(() => {
            setCallDuration(Math.floor((Date.now() - callStartRef.current) / 1000));
        }, 1000);

        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [callState]);

    // ── Connecting animation (3s fake dial) ─────────

    useEffect(() => {
        cancelFollowUp(session.id);

        // Resolve user name
        const ui = resolveUserIdentity(session.contactId, "chat");
        userNameRef.current = ui?.name || "你";

        // Load existing messages for context
        messagesRef.current = loadChatMessages(session.id);

        // Insert system message (skip if already exists from strict mode remount)
        const lastMsg = messagesRef.current[messagesRef.current.length - 1];
        const initRole = initiator === "character" ? "assistant" : "user";
        if (!lastMsg || !(lastMsg.content.includes("发起了语音通话"))) {
            const callMsg = initiator === "character"
                ? `[我向${userNameRef.current}发起了语音通话]`
                : `[我向${character.name}发起了语音通话]`;
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: initRole,
                content: callMsg,
            });
            messagesRef.current = [...messagesRef.current, sysMsg];
        }

        // User-initiated: auto-connect after 3s fake dial
        // Character-initiated: wait for user to accept
        let connectTimer: NodeJS.Timeout | undefined;
        if (initiator !== "character") {
            connectTimer = setTimeout(() => {
                setCallState("IDLE");
            }, 3000);
        }

        return () => {
            if (connectTimer) clearTimeout(connectTimer);
            if (timerRef.current) clearInterval(timerRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Track first connect + start idle timer
    useEffect(() => {
        if (callState !== "CONNECTING" && !hasConnectedRef.current) {
            hasConnectedRef.current = true;
            resetUserIdleTimer();
        }
    }, [callState, resetUserIdleTimer]);

    // ── Format time MM:SS ───────────────────────────────

    const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
    };

    // ── State label ───────────────────────────────────

    const stateLabel = (): string => {
        switch (callState) {
            case "CONNECTING": return initiator === "character" ? "来电..." : "正在呼叫...";
            case "IDLE": return isMuted ? "已静音" : "通话中";
            case "USER_SPEAKING": return "正在聆听...";
            case "PROCESSING": return "对方正在思考...";
            case "AI_SPEAKING": return "对方正在说话...";
            case "ENDED": return "通话已结束";
        }
    };

    // ── AI response processing (same logic as chat-room) ──

    const processAIResponse = useCallback((aiResponseText: string): { cleanParts: string[]; stateValues: StateValue[] } => {
        // Use shared parseAIResponse for full rich media support (stickers, quotes, etc.)
        const previousState = getLatestCharacterStateValues(session.contactId);

        const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(aiResponseText, previousState);

        // Filter out non-chat action types (voice_call, video_call, poke, etc.)
        const chatParts = parts.filter(p =>
            !p.mediaType || !["voice_call", "video_call", "poke", "accept_red_packet", "decline_red_packet", "accept_transfer", "decline_transfer", "accept_payment_request", "decline_payment_request"].includes(p.mediaType)
        );

        // Save messages to storage
        if (chatParts.length === 0 && (statusPanel || innerMonologue)) {
            const aiMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: "",
                statusPanel,
                innerMonologue,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
            });
            messagesRef.current = [...messagesRef.current, aiMsg];
        } else {
            const newMsgs = chatParts.map((part, idx) =>
                pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: voiceDisplayText(part.content),
                    mediaType: part.mediaType,
                    mediaData: part.mediaData,
                    statusPanel: idx === 0 && statusPanel ? statusPanel : undefined,
                    innerMonologue: idx === 0 && innerMonologue ? innerMonologue : undefined,
                    stateValues: idx === 0 && stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues: idx === 0 ? freshStateValues : undefined,
                })
            );
            messagesRef.current = [...messagesRef.current, ...newMsgs];
        }

        // Return clean text parts for TTS (exclude rich media content)
        const cleanParts = chatParts
            .filter(p => !p.mediaType && p.content.trim())
            .map(p => p.content);

        return { cleanParts, stateValues };
    }, [session.id, session.contactId]);

    // ── Full conversation turn ──────────────────────

    const runConversationTurn = useCallback(async (userText?: string, options?: { followUp?: boolean }) => {
    clearSilenceFollowUp();
    if (!options?.followUp) silenceFollowUpsRef.current = 0;
        // 1. Save user message (skip for initial greeting)
        if (userText) {
            const userMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: userText,
            });
            messagesRef.current = [...messagesRef.current, userMsg];

            // Add user subtitle
            setSubtitles(prev => [...prev, { id: userMsg.id, role: "user", text: userText }]);
        }

        // 2. Switch to PROCESSING
        setCallState("PROCESSING");
        setInterimText("");
const promptHistory = options?.followUp
  ? [...messagesRef.current, {
      id: `call-silence-${Date.now()}`,
      sessionId: session.id,
      role: "user" as const,
      content: CALL_SILENCE_FOLLOW_UP_CUE,
      status: "sent" as const,
      createdAt: new Date().toISOString(),
    }]
  : messagesRef.current;
        
        try {
            // 3. Generate AI response
          const aiResponseText = flattenCompletionResult(await generateChatCompletion(session, promptHistory, {
                appTags: ["chat", "voice"],
          forceEnableTools: true,
          }));

            // Bail if call ended during generation
            if (stateRef.current === "ENDED") return;

            // 4. Process response
            const { cleanParts } = processAIResponse(aiResponseText);
            const spokenText = cleanParts.join("\n");
            const displayText = voiceDisplayText(spokenText);
            const speechText = voiceSpeechText(stripBilingualForSpeech(spokenText));

            if (!displayText && !speechText) {
                setCallState("IDLE");
                return;
            }

            // 5. Add AI subtitle
            const subtitleId = `ai-${Date.now()}`;
            if (displayText) setSubtitles(prev => [...prev, { id: subtitleId, role: "assistant", text: displayText }]);

            // 6. TTS
            setCallState("AI_SPEAKING");

            const voiceConfig = resolveVoiceConfig(session.contactId);
            if (voiceConfig) {
                try {
                    const audioBlob = await synthesizeSpeech(speechText, voiceConfig);
                    if (stateRef.current === "ENDED") return;

                    if (audioBlob) {
                        const { promise, abort } = playCallAudio(audioBlob);
                        audioAbortRef.current = abort;
                        await promise;
                        audioAbortRef.current = null;
                    }
                } catch (e) {
                    console.warn("[VoiceCall] TTS failed:", e);
                    if (voiceConfig.provider === "FishAudio" && stateRef.current !== "ENDED") setSubtitles(prev => [...prev, {
                        id: `tts-err-${Date.now()}`, role: "assistant", text: `⚠️ ${e instanceof Error ? e.message : "Fish Audio 语音合成失败"}`,
                    }]);
                }
            }

                       if (stateRef.current !== "ENDED") {
                silenceEligibleRef.current = true;
                if (iosDevice) await releaseIosAudioSessionForMic();
                setCallState("IDLE");
            }
        } catch (error: any) {
            console.error("[VoiceCall] Error:", error);
            if (stateRef.current !== "ENDED") {
                setSubtitles(prev => [...prev, {
                    id: `err-${Date.now()}`,
                    role: "assistant",
                    text: `⚠️ ${error?.message || "发送失败"}`,
                }]);
                setCallState("IDLE");
            }
        }
    }, [session, processAIResponse, playCallAudio, clearSilenceFollowUp]);
    const armSilenceFollowUp = useCallback(() => {
        clearSilenceFollowUp();
        if (!silenceEligibleRef.current) return;
        if (silenceFollowUpsRef.current >= CALL_SILENCE_FOLLOW_UP_MAX) return;
        silenceTimerRef.current = setTimeout(() => {
            silenceTimerRef.current = null;
            if (stateRef.current !== "IDLE") return;
            if (silenceFollowUpsRef.current >= CALL_SILENCE_FOLLOW_UP_MAX) return;
            silenceFollowUpsRef.current += 1;
            stateRef.current = "PROCESSING";
            void runConversationTurn(undefined, { followUp: true });
        }, CALL_SILENCE_FOLLOW_UP_MS);
    }, [clearSilenceFollowUp, runConversationTurn]);

    // 角色说完回到通话中后静默 1 分钟再追发；开口、静音、挂断则取消
    useEffect(() => {
        if (callState === "IDLE" && !isMuted) {
            armSilenceFollowUp();
            return () => clearSilenceFollowUp();
        }
        clearSilenceFollowUp();
    }, [callState, isMuted, armSilenceFollowUp, clearSilenceFollowUp]);
    
    // ── Auto-listen: 进入 IDLE 自动开始监听 ────────

    const startListening = useCallback(() => {
        if (holdToTalk) return; // 按住说话模式不用 Web Speech 自动监听
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        setInterimText("");
        interimTextRef.current = "";

        const stt = createSTTSession({
            onInterim: (text) => {
                resetUserIdleTimer();
                setInterimText(text);
                interimTextRef.current = text;
                // 有中间结果 → 切到 USER_SPEAKING
                if (stateRef.current === "IDLE") {
    clearSilenceFollowUp();
    stateRef.current = "USER_SPEAKING";
    setCallState("USER_SPEAKING");
}
            },
            onFinal: (text) => {
                resetUserIdleTimer();
                sttRef.current = null;
                if (text.trim()) {
                    runConversationTurn(text.trim());
                } else {
                    setInterimText("");
                    setCallState("IDLE");
                }
            },
            onError: (error) => {
                console.warn("[VoiceCall] STT error:", error);
                sttRef.current = null;
                setInterimText("");
                showSttCompatibilityWarning();
                // 严重错误，回到 IDLE（会触发重新监听）
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    setCallState("IDLE");
                }
            },
            onNoSpeech: () => {
                // 没检测到语音 → 静默重新开始监听
                sttRef.current = null;
                showSttCompatibilityWarning();
                if (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING") {
                    // 短暂延迟后重启，避免快速循环
                    setTimeout(() => {
                        if (stateRef.current === "IDLE") {
                            startListening();
                        }
                    }, 300);
                }
            },
            onEnd: () => {
                // 没有 finalText 也没有 no-speech → 用 interimRef 兜底
                sttRef.current = null;
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    const fallback = interimTextRef.current;
                    if (fallback.trim()) {
                        runConversationTurn(fallback.trim());
                    } else {
                        setInterimText("");
                        setCallState("IDLE");
                    }
                }
            },
        }, "zh-CN");

        sttRef.current = stt;

        if (stt.isSupported) {
            stt.start();
        } else {
            sttRef.current = null;
            showSttCompatibilityWarning();
        }
    }, [androidTextInputOnly, holdToTalk, runConversationTurn, session.contactId, showSttCompatibilityWarning]);

    // IDLE 时自动开启监听（按住说话模式无自动监听，识别只在按住期间发生）
    // iOS 上 Web Speech 在 Web Audio 播放结束后经常假死，需要更长延迟 + 强制 abort 旧会话再重启
    useEffect(() => {
    if (holdToTalk) return;
    if (inputMode === "text" && sttRef.current) {
        sttRef.current.abort();
        sttRef.current = null;
        setInterimText("");
    }
    if (!androidTextInputOnly && inputMode === "voice" && callState === "IDLE" && !isMuted) {
        const delay = iosDevice ? 1200 : 600;
        let cancelled = false;
        const timers: number[] = [];
        const tryStart = async (attempt: number) => {
            if (cancelled || stateRef.current !== "IDLE") return;
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            // iOS 27: re-release audio session right before grabbing the mic again
            if (iosDevice && attempt === 0) {
                try { await releaseIosAudioSessionForMic(); } catch {}
            }
            if (cancelled || stateRef.current !== "IDLE") return;
            startListening();
            if (attempt < 3) {
                const t = window.setTimeout(() => {
                    if (!cancelled && stateRef.current === "IDLE" && !sttRef.current) {
                        tryStart(attempt + 1);
                    }
                }, 700);
                timers.push(t);
            }
        };
        timers.push(window.setTimeout(() => { void tryStart(0); }, delay));
        return () => {
            cancelled = true;
            timers.forEach(clearTimeout);
        };
    }
    if (isMuted && sttRef.current) {
        sttRef.current.abort();
        sttRef.current = null;
    }
}, [androidTextInputOnly, holdToTalk, callState, isMuted, inputMode, startListening]);

    const handleInputModeToggle = useCallback(() => {
        if (androidTextInputOnly) {
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
            return;
        }
        const next = inputMode === "voice" ? "text" : "voice";
        if (next === "text" && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
        }
        setInputMode(next);
    }, [androidTextInputOnly, inputMode]);

    const handleSendTyped = useCallback(() => {
        const text = typedText.trim();
        if (!text) return;
        if (stateRef.current === "PROCESSING" || stateRef.current === "AI_SPEAKING") return;
        setTypedText("");
        runConversationTurn(text);
    }, [typedText, runConversationTurn]);

    // 按住说话：松手转写结果直接交付；按下期间取消对方播放，避免录到对方声音
    const holdInput = useHoldToTalk({
        contactId: session.contactId,
        onTranscript: (text) => runConversationTurn(text),
        onPressStart: () => {
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            setCallState("USER_SPEAKING");
        },
        onCancel: () => {
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
        },
        onEmpty: () => {
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
        },
    });

    // ── Hangup ─────────────────────────────────────

    const handleHangup = useCallback(() => {
        // Stop STT
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        // Stop audio
        if (audioAbortRef.current) {
            audioAbortRef.current();
            audioAbortRef.current = null;
        }
        if (timerRef.current) clearInterval(timerRef.current);
        if (userIdleTimerRef.current) clearTimeout(userIdleTimerRef.current);

        // Save end message
        const endMsg = pushChatMessage({
            sessionId: session.id,
            role: "user",
            content: `[语音通话结束，通话时长 ${formatTime(callDuration)}]`,
        });
        messagesRef.current = [...messagesRef.current, endMsg];

        setCallState("ENDED");

        // Auto close after brief delay
        setTimeout(() => onEnd(), 1500);
    }, [session.id, callDuration, onEnd]);

    // ── Mute toggle ───────────────────────────────

    const handleMuteToggle = useCallback(() => {
        setIsMuted(prev => {
            const next = !prev;
            if (next && sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            return next;
        });
    }, []);

    // ── Render ─────────────────────────────────────

    return (
        <div className="fixed inset-0 z-50 flex flex-col" style={{ background: "#0a0a0a" }}>
            {/* Background */}
            {bgImageResolved && (
                <div
                    className="absolute inset-0 bg-cover bg-center"
                    style={{ backgroundImage: `url(${bgImageResolved})`, filter: "brightness(0.3)" }}
                />
            )}
            <div className="absolute inset-0 bg-gradient-to-b from-black/40 via-transparent to-black/60" />

            {/* Top bar */}
            <div className="relative z-10 flex items-center justify-between px-4 pt-12 pb-2">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-white text-sm">
                        {character.name.slice(0, 1)}
                    </div>
                    <div>
                        <div className="text-white text-sm font-medium">{character.name}</div>
                        <div className="text-white/60 text-xs">{stateLabel()} · {formatTime(callDuration)}</div>
                    </div>
                </div>
                <CallVolumeControl />
            </div>

            {/* Subtitles */}
            <div ref={subtitleScrollRef} className="relative z-10 flex-1 overflow-y-auto px-4 py-2 space-y-2">
                {subtitles.map(entry => (
                    <div key={entry.id} className={`text-sm ${entry.role === "user" ? "text-right" : "text-left"}`}>
                        <span className={`inline-block px-3 py-1.5 rounded-2xl max-w-[80%] ${entry.role === "user" ? "bg-white/20 text-white" : "bg-black/40 text-white/90"}`}>
                            <BilingualTextBlock text={entry.text} />
                        </span>
                    </div>
                ))}
                {interimText && (
                    <div className="text-right">
                        <span className="inline-block px-3 py-1.5 rounded-2xl bg-white/10 text-white/50 text-sm italic">
                            {interimText}
                        </span>
                    </div>
                )}
            </div>

            {/* Bottom controls */}
            <div className="relative z-10 pb-8 pt-4" style={keyboardOffsetStyle}>
                {inputMode === "text" ? (
                    <div className="flex items-center gap-2 px-4">
                        <button onClick={handleInputModeToggle} className="ui-call-btn ui-call-btn-ghost">
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>
                        </button>
                        <input
                            value={typedText}
                            onChange={e => setTypedText(e.target.value)}
                            onKeyDown={e => { if (e.key === "Enter") handleSendTyped(); }}
                            placeholder="输入文字..."
                            className="flex-1 bg-white/10 text-white rounded-full px-4 py-2 text-sm outline-none"
                        />
                        <button onClick={handleSendTyped} className="ui-call-btn ui-call-btn-success">
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
                        </button>
                    </div>
                ) : (
                    <div className="flex items-center justify-center gap-6">
                        {!holdToTalk && (
                            <button onClick={handleMuteToggle} className={`ui-call-btn ${isMuted ? "ui-call-btn-danger" : "ui-call-btn-ghost"}`}>
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    {isMuted ? (
                                        <>
                                            <line x1="1" y1="1" x2="23" y2="23" />
                                            <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                                            <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
                                            <line x1="12" y1="19" x2="12" y2="23" />
                                            <line x1="8" y1="23" x2="16" y2="23" />
                                        </>
                                    ) : (
                                        <>
                                            <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                                            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                            <line x1="12" y1="19" x2="12" y2="23" />
                                            <line x1="8" y1="23" x2="16" y2="23" />
                                        </>
                                    )}
                                </svg>
                            </button>
                        )}
                        {holdToTalk && (
                            <button
                                {...holdInput.buttonProps}
                                className={`ui-call-btn ${holdInput.recState === "recording" ? "ui-call-btn-danger" : "ui-call-btn-ghost"}`}
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                    <line x1="12" y1="19" x2="12" y2="23" />
                                    <line x1="8" y1="23" x2="16" y2="23" />
                                </svg>
                            </button>
                        )}
                        <button
                            onClick={handleHangup}
                            className="ui-call-btn ui-call-btn-danger"
                        >
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                        {!androidTextInputOnly && (
                            <button onClick={handleInputModeToggle} className="ui-call-btn ui-call-btn-ghost">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 6h16M4 12h16M4 18h7"/></svg>
                            </button>
                        )}
                    </div>
                )}
            </div>

            {!androidTextInputOnly && showSttWarning && (
                <CallSttWarningDialog
                    onClose={() => setShowSttWarning(false)}
                    onNeverShow={handleNeverShowSttWarning}
                />
            )}
        </div>
    );
}
