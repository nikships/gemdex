/** Passed to `python -c`, so it updates with the package instead of the installed runtime. */
export const LITERT_WORKER = String.raw`
import os, sys, json, math

# Reserve real fd 1 exclusively for JSONL responses; redirect C++ stdout logs to stderr.
_proto_fd = os.dup(1)
os.dup2(2, 1)
protocol = os.fdopen(_proto_fd, 'w', buffering=1, encoding='utf-8')
sys.stdout = sys.stderr

import litert_lm
import ai_edge_litert_sdk_apple_coreai as coreai_sdk

model_path = sys.argv[1]
cache_dir = sys.argv[2]
os.makedirs(cache_dir, exist_ok=True)

PREFIX = {
    'query': 'task: search result | query: ',
    'document': 'title: {title} | text: ',
}

dispatch_dir = str(coreai_sdk.get_dispatch_lib_dir())

def embed_one(engine, kind, item):
    if 'text' in item:
        text = item['text']
        if not isinstance(text, str):
            raise ValueError('Invalid text input')
        title = item.get('title', 'none')
        if not isinstance(title, str):
            raise ValueError('Invalid title input')
        prompt = PREFIX[kind].replace('{title}', title) + text.strip()
        vec = list(engine.compute_embedding(prompt).embedding)
    else:
        path, mime = item.get('path'), item.get('mimeType')
        if not isinstance(path, str) or not isinstance(mime, str):
            raise ValueError('Media input requires a path and mimeType')
        if mime.startswith('image/'):
            content = litert_lm.Content.ImageFile(path)
        elif mime.startswith('audio/'):
            content = litert_lm.Content.AudioFile(path)
        else:
            raise ValueError('Unsupported media type ' + mime)
        vec = list(engine.compute_embedding(content).embedding)
    if len(vec) != 768 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in vec):
        raise ValueError('Invalid LiteRT embedding')
    return vec

with litert_lm.EmbeddingEngine(
    model_path,
    backend=litert_lm.Backend.NPU(litert_dispatch_lib_dir=dispatch_dir),
    cache_dir=cache_dir,
) as engine:
    while True:
        line = sys.stdin.buffer.readline(1024 * 1024 + 1)
        if not line:
            break
        if len(line) > 1024 * 1024:
            raise ValueError('Oversized protocol frame')
        request = json.loads(line)
        try:
            items, kind = request['inputs'], request.get('kind')
            if kind not in PREFIX:
                raise ValueError('Invalid embedding kind')
            if not isinstance(items, list) or not 1 <= len(items) <= 32 or not all(isinstance(i, dict) for i in items):
                raise ValueError('Invalid input batch')
            response = {'id': request['id'], 'vectors': [embed_one(engine, kind, item) for item in items]}
        except Exception as error:
            response = {'id': request['id'], 'error': str(error)}
        protocol.write(json.dumps(response, allow_nan=False) + '\n')
        protocol.flush()
`;
