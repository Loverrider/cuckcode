import path from 'node:path';
import os from 'node:os';

export const DEFAULT_CONFIG = {
  baseUrl: process.env.QWEN4_URL || 'http://127.0.0.1:8080',
  apiKey: process.env.QWEN4_API_KEY || 'local-qwen4',
  model: process.env.QWEN4_MODEL || 'qwen4-35b-a3b-abliterated',
  maxContextTokens: Number(process.env.QWEN4_MAX_CTX || 65536),
  compactThreshold: 0.72,
  pruneToolThreshold: 0.52,
  maxToolOutputChars: 14000,
  maxReadLines: 500,
  maxReadBytes: 28000,
  commandTimeoutSec: 180,
  goalMaxTurns: Number(process.env.QWEN4_GOAL_MAX_TURNS || 0),
  // 'auto' | 'on' | 'off'
  thinkingMode: (process.env.QWEN4_THINK || 'auto').toLowerCase(),
  autoApprove: (process.env.QWEN4_AUTO || 'off').toLowerCase() === 'on',
  vaultPath: process.env.QWEN4_VAULT || '',
  sessionsDirName: '.qwen4-sessions',
  qwen4Root: path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..'),
  hostname: os.hostname(),
};

export function getSamplingParams(thinkingEnabled) {
  if (thinkingEnabled) {
    return {
      temperature: 0.7,
      top_p: 0.95,
      min_p: 0.08,
      top_k: 0,
      max_tokens: 6144,
      chat_template_kwargs: { enable_thinking: true },
    };
  }
  return {
    temperature: 0.6,
    top_p: 0.8,
    top_k: 20,
    presence_penalty: 1.15,
    max_tokens: 4096,
    chat_template_kwargs: { enable_thinking: false },
  };
}
