// OpenAI-style wire types shared by the agent modules (pure).

export interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  name?: string;
  /**
   * Interleaved thinking: reasoning of an assistant message that called tools, kept ONLY while its user turn is
   * active (sent natively to llama-server so the model remembers its hypothesis between tool steps and the KV cache
   * matches what was generated). Stripped when the next user turn starts and during compaction.
   */
  reasoning_content?: string;
  /** Internal link to the originating UserMessage.id in the UI (stripped before sending over HTTP). */
  uiId?: string;
  /** Internal archive label of a user turn that is not a real user request (e.g. `ciclo 3`); stripped before sending over HTTP. */
  turnLabel?: string;
}
