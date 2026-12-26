// 语音转文字通道：Fish Audio ASR（POST /v1/asr，model 头选模型）。
// Key 只从服务器环境变量读（FISH_AUDIO_API_KEY / FISH_API_KEY），
// 没配时明确报 ASR_NOT_CONFIGURED，前端退回浏览器听写，不装成功。
const ASR_URL = 'https://api.fish.audio/v1/asr';
const ASR_MODEL = 'transcribe-2-pro';

const asrKey = (env = process.env) =>
  String(env.FISH_AUDIO_API_KEY || env.FISH_API_KEY || '').trim();
const asrConfigured = (env = process.env) => !!asrKey(env);

// 去掉说话人标记与情绪标签，留干净文本
function cleanTranscript(text) {
  return String(text || '')
    .replace(/<\|speaker:\d+\|>/g, ' ')
    .replace(/\[(?:高兴|难过|生气|laughter|laughs|sighs?|crying)\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function transcribeAudio(bytes, mime, opts = {}) {
  const key = opts.key ?? asrKey(opts.env);
  if (!key) throw Object.assign(
    new Error('服务器还没配语音转文字通道（Fish Audio），先用浏览器听写'),
    { status: 503, code: 'ASR_NOT_CONFIGURED' });
  if (!bytes?.length) throw Object.assign(
    new Error('没有收到语音内容'), { status: 400, code: 'ASR_EMPTY' });
  const fetchFn = opts._fetch || globalThis.fetch;
  const form = new FormData();
  form.append('audio', new Blob([bytes], { type: mime || 'audio/webm' }), 'voice.webm');
  form.append('language', 'zh');
  form.append('diarize', 'false');
  form.append('tag_audio_events', 'false');
  form.append('verbatim', 'false');
  let res;
  try {
    res = await fetchFn(ASR_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, model: ASR_MODEL },
      body: form,
      signal: AbortSignal.timeout(opts.timeoutMs || 120000),
    });
  } catch (e) {
    throw Object.assign(new Error('语音转文字连不上服务，稍后再试'),
      { status: 502, code: 'ASR_UNREACHABLE', cause: e });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? '语音转文字的 key 不对或没权限'
      : res.status === 402 ? '语音转文字额度不足'
      : '语音转文字失败（HTTP ' + res.status + '）';
    throw Object.assign(new Error(hint + '，可以先用浏览器听写'),
      { status: 502, code: 'ASR_FAILED' });
  }
  const text = cleanTranscript(data.text);
  if (!text) throw Object.assign(
    new Error('这条语音没听出文字（太短或太吵）'), { status: 422, code: 'ASR_NO_SPEECH' });
  return { text, duration: data.duration || null, language: data.language_code || 'zh' };
}

module.exports = { ASR_URL, ASR_MODEL, asrKey, asrConfigured, cleanTranscript, transcribeAudio };
