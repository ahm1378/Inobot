// The server and the worker both validate the request. The worker does not trust
// the server to enforce the capabilities chosen by the local operator.
export const standardTools = ['info', 'list', 'search', 'read'];
export const advisorTools = ['codex', 'antigravity'];
export const jobLifetime = 180_000;
export const maxResultBytes = 48_000;

export function reject(message = 'درخواست دستگاه معتبر نیست.', status = 400) {
  throw Object.assign(new Error(message), { status, public: true });
}

export function validText(value, maxLength) {
  return typeof value === 'string' && value.trim() && value.length <= maxLength &&
    !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function safeName(name) {
  return validText(name, 255) && !name.startsWith('.') && name.trim() === name &&
    !/[\\/:\n]/u.test(name) &&
    !/^(?:node_modules|venv|id_(?:rsa|dsa|ecdsa|ed25519).*|private|proc|sys|dev)$/i.test(name) &&
    !/(?:secrets?|credentials?|passwords?|tokens?|service[-_]?account|api[-_]?key|(?:^|\.)env(?:\.|$)|\.(?:key|pem|p12|pfx|kdbx|jks|db|sqlite\d?)(?:[-.]|$))/i.test(name);
}

export function validate(tool, args, capabilities) {
  if (!capabilities.includes(tool)) reject('این قابلیت روی دستگاه فعال نیست.', 403);
  if (!args || typeof args !== 'object' || Array.isArray(args)) reject();
  const allowed = {
    info: [], list: ['path'], search: ['path', 'query'], read: ['path'],
    codex: ['prompt'], antigravity: ['prompt'],
  };
  if (!Object.hasOwn(allowed, tool) || Object.keys(args).some(key => !allowed[tool].includes(key))) reject();
  if (tool === 'read' || args.path !== undefined) {
    const path = args.path;
    if (!(path === '.' && tool !== 'read') &&
        (!validText(path, 1024) || path.split('/').length > 32 || !path.split('/').every(safeName))) {
      reject('مسیر فایل باید داخل پوشهٔ اشتراکی باشد.');
    }
  }
  if (tool === 'search' && !validText(args.query, 150)) reject('عبارت جست‌وجو معتبر نیست.');
  if (advisorTools.includes(tool) && !validText(args.prompt, 4000)) reject('متن پرسش معتبر نیست.');
}
