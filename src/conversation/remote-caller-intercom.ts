import type { ConversationMessage, VoiceCommand } from '../types';
import { INTERCOM_ENTER, INTERCOM_ENTER_WORD, INTERCOM_EXIT, INTERCOM_EXIT_WORD, isIntercomCommandType } from '../voicecmd/defaults';
import { conversationQuery } from './query';

const CALLER_ENTRY = 'remote-caller';
const MESSAGE_ACTION = 'miot.intercom.message';
const MODE_ACTION = 'miot.intercom.mode';
const IDLE_TIMEOUT_MS = 60_000;

interface IntercomSession {
  accountId: string;
  deviceId: string;
  deviceName: string;
  timer: any;
  lastMessageAt: number;
}

function normalizeCommand(text: string): string {
  return text.trim().replace(/[。！!？?，,、\s]+$/g, '');
}

function sessionKey(accountId: string, deviceId: string): string {
  return accountId + ':' + deviceId;
}

/**
 * 对讲模式在 Miot 服务端运行，不依赖 Caller 页面是否打开。
 * 只有进入模式后的普通识别文本会转发；控制词不会进入聊天记录。
 */
export class RemoteCallerIntercom {
  private sessions = new Map<string, IntercomSession>();

  constructor(
    private speak: (accountId: string, deviceId: string, text: string) => Promise<unknown>,
    private loadCommands: () => Promise<VoiceCommand[]>,
  ) {}

  async handle(message: ConversationMessage): Promise<boolean> {
    const text = conversationQuery(message);
    const command = normalizeCommand(text);
    const key = sessionKey(message.account_id, message.device_id);
    let enter = command === INTERCOM_ENTER_WORD;
    let exit = command === INTERCOM_EXIT_WORD;
    if (command && !enter && !exit) {
      try {
        const aliases = (await this.loadCommands()).filter(item =>
          isIntercomCommandType(item.type) && item.enabled &&
          Array.isArray(item.keywords) &&
          item.keywords.some(word => typeof word === 'string' && normalizeCommand(word) === command));
        enter = aliases.some(item => item.type === INTERCOM_ENTER);
        exit = aliases.some(item => item.type === INTERCOM_EXIT);
      } catch (error) {
        songloft.log.warn('[RemoteCallerIntercom] loading voice commands failed: ' + String(error));
      }
    }
    const session = this.sessions.get(key);

    if (exit && session) {
      await this.exit(key, session, 'voice');
      return true;
    }
    if (enter) {
      if (!session) {
        const next: IntercomSession = {
          accountId: message.account_id,
          deviceId: message.device_id,
          deviceName: message.device_name || '',
          timer: null,
          lastMessageAt: 0,
        };
        this.sessions.set(key, next);
        await this.sendMode(next, true, 'voice');
        void this.speak(next.accountId, next.deviceId, '已进入对讲模式，请说。')
          .catch(error => songloft.log.warn('[RemoteCallerIntercom] enter prompt failed: ' + String(error)));
        songloft.log.info('[RemoteCallerIntercom] entered device=' + next.deviceId);
      }
      return true;
    }

    if (command === INTERCOM_EXIT_WORD) return true;

    if (!session) return false;

    // 模式中接管该设备的识别文本，避免同时被音乐/聊天语音引擎处理。
    if (!text) return true;

    session.lastMessageAt = Date.now();
    this.armTimeout(key, session);

    const payload = {
      id: message.message?.request_id || key + ':' + String(message.message?.timestamp_ms || session.lastMessageAt),
      timestamp: message.message?.timestamp_ms || session.lastMessageAt,
      account_id: message.account_id,
      device_id: message.device_id,
      device_name: message.device_name || session.deviceName,
      text,
    };

    try {
      await songloft.comm.send(CALLER_ENTRY, MESSAGE_ACTION, payload);
    } catch (error) {
      songloft.log.error('[RemoteCallerIntercom] message delivery failed device=' + session.deviceId + ': ' + String(error));
    }
    return true;
  }

  private armTimeout(key: string, session: IntercomSession): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      const current = this.sessions.get(key);
      if (current !== session) return;
      void this.exit(key, session, 'timeout');
    }, IDLE_TIMEOUT_MS);
  }

  private async exit(key: string, session: IntercomSession, reason: 'voice' | 'timeout'): Promise<void> {
    if (this.sessions.get(key) !== session) return;
    this.sessions.delete(key);
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    await this.sendMode(session, false, reason);
    const prompt = reason === 'timeout' ? '对讲模式已超时退出。' : '已退出对讲模式。';
    void this.speak(session.accountId, session.deviceId, prompt)
      .catch(error => songloft.log.warn('[RemoteCallerIntercom] exit prompt failed: ' + String(error)));
    songloft.log.info('[RemoteCallerIntercom] exited device=' + session.deviceId + ' reason=' + reason);
  }

  private async sendMode(session: IntercomSession, active: boolean, reason: string): Promise<void> {
    try {
      await songloft.comm.send(CALLER_ENTRY, MODE_ACTION, {
        account_id: session.accountId,
        device_id: session.deviceId,
        device_name: session.deviceName,
        active,
        reason,
        timestamp: Date.now(),
      });
    } catch (error) {
      songloft.log.warn('[RemoteCallerIntercom] mode event delivery failed: ' + String(error));
    }
  }

  close(): void {
    for (const session of this.sessions.values()) {
      if (session.timer) clearTimeout(session.timer);
    }
    this.sessions.clear();
  }
}
