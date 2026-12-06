/**
 * Multi-provider LLM streaming & generation runner for InkLoom Studio.
 * Supports:
 * 1. OpenAI-compatible Chat Completions (DeepSeek, OpenRouter, SiliconFlow, OpenAI, local vLLM/Ollama)
 * 2. Google Gemini Generative Language API
 * 3. Anthropic Messages API
 */

export async function runDirectLlmGeneration({
  provider = 'openai_compat',
  baseUrl = '',
  apiKey = '',
  model = '',
  systemPrompt = '',
  userPrompt = '',
  messages = null,
  onChunk = null,
}) {
  const key = String(apiKey || '').trim() ||
    (provider === 'gemini' ? process.env.GEMINI_API_KEY : '') ||
    (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : '') ||
    process.env.OPENAI_API_KEY || '';

  if (!key && !baseUrl.includes('127.0.0.1') && !baseUrl.includes('localhost')) {
    throw new Error('未检测到 API Key：可在本卡对话浮窗点「⚙️ 本卡模型/Key」或右上角全局设置填入 API Key，也可切换为「🤖 反重力会话联动」免 Key 对话。');
  }

  const normalizedTurns = Array.isArray(messages) && messages.length
    ? messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
        .map((m) => ({ role: m.role, content: String(m.content) }))
    : [{ role: 'user', content: String(userPrompt || '') }];

  if (provider === 'gemini') {
    const mdl = model || 'gemini-2.5-pro';
    const root = (baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const url = `${root}/v1beta/models/${encodeURIComponent(mdl)}:generateContent?key=${encodeURIComponent(key)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
        contents: normalizedTurns.map((t) => ({
          role: t.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: t.content }],
        })),
        generationConfig: { temperature: 0.78 },
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(json.error?.message || `Gemini HTTP ${resp.status}`);
    const text = (json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (onChunk) onChunk(text, text);
    return text;
  }

  if (provider === 'anthropic') {
    const mdl = model || 'claude-sonnet-4-5-20250929';
    const root = (baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    const url = root.endsWith('/v1/messages') ? root : `${root}/v1/messages`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: mdl,
        max_tokens: 8192,
        system: systemPrompt || undefined,
        messages: normalizedTurns,
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(json.error?.message || `Anthropic HTTP ${resp.status}`);
    const text = (json.content || []).map((b) => b.text || '').join('');
    if (onChunk) onChunk(text, text);
    return text;
  }

  // Default: OpenAI-compatible streaming Chat Completions (DeepSeek, OpenRouter, SiliconFlow, etc.)
  const root = (baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const url = root.endsWith('/chat/completions')
    ? root
    : root.endsWith('/v1')
    ? `${root}/chat/completions`
    : `${root}/v1/chat/completions`;
  const mdl = model || 'deepseek-chat';

  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: mdl,
      stream: true,
      temperature: 0.8,
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        ...normalizedTurns,
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`模型接口报错 (${resp.status}): ${errText.slice(0, 180)}`);
  }

  if (!resp.body) {
    const json = await resp.json();
    const text = json.choices?.[0]?.message?.content || '';
    if (onChunk) onChunk(text, text);
    return text;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';

  for await (const chunk of resp.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const ln = raw.trim();
      if (!ln.startsWith('data:')) continue;
      const dataStr = ln.slice(5).trim();
      if (dataStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(dataStr);
        const delta = parsed.choices?.[0]?.delta?.content || '';
        if (delta) {
          fullText += delta;
          if (onChunk) onChunk(delta, fullText);
        }
      } catch {
        // Ignore partial JSON lines
      }
    }
  }
  return fullText;
}
