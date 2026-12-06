"""Native Hermes adapter for the upstream Geppetto memory and learn-nudge hooks."""
import json
import logging
from pathlib import Path
import subprocess
import threading

_CTX = None
_CHILD_SESSIONS = set()
_TURN_SESSIONS = {}

_SETTINGS = json.loads(Path(__file__).with_name('settings.json').read_text(encoding='utf-8'))
_LOCK = threading.RLock()


def _run(payload):
    from hermes_cli.plugins import _resolve_hook_callback_timeout
    timeout = _resolve_hook_callback_timeout()
    with _LOCK:
        proc = subprocess.run(
            [_SETTINGS['node'], str(Path(__file__).with_name('bridge.mjs'))],
            input=json.dumps({**payload, 'projectRoot': _SETTINGS['projectRoot']}),
            capture_output=True, text=True, encoding='utf-8',
            cwd=_SETTINGS['projectRoot'], check=True,
            timeout=timeout if timeout > 0 else None,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
    if proc.stderr:
        logging.getLogger(__name__).warning('Geppetto bridge: %s', proc.stderr.rstrip())
    return json.loads(proc.stdout)


def _reminder(reason):
    if not reason:
        return ''
    command = f'"{_SETTINGS["node"]}" "{_SETTINGS["scripts"]}/signal.mjs"'
    return ('Geppetto learning reminder: al termine del compito e prima della risposta finale, '
            'valuta se il lavoro ha evidenziato attriti o lezioni riutilizzabili '
            'con la skill geppetto/geppetto-learn. '
            'Registra un segnale solo se utile; preserva il perimetro e le autorizzazioni. '
            f'Per il segnale usa {command} "<attrito>" --key <chiave> --session <sessione> --category <categoria> '
            f'--scope hermes-default dalla cartella {_SETTINGS["projectRoot"]}. '
            'Usa --list per le sole chiavi aperte e --evidence <riferimento> per other; '
            'non inventare provenienza o indipendenza.')


def _feedback_enabled():
    config_path = Path(_SETTINGS['projectRoot']) / '.geppetto' / 'config.json'
    try:
        config = json.loads(config_path.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        return False
    hooks = config.get('hooks') if isinstance(config, dict) else None
    classifier = hooks.get('feedbackClassifier') if isinstance(hooks, dict) else None
    return isinstance(classifier, dict) and classifier.get('enabled') is True


def before_turn(session_id='', turn_id='', parent_session_id='', user_message=None, conversation_history=None, **_):
    if not session_id or parent_session_id or session_id in _CHILD_SESSIONS:
        return None
    payload = {'phase': 'begin', 'session_id': session_id, 'turn_id': turn_id}
    if isinstance(user_message, str) and _feedback_enabled():
        payload['prompt'] = user_message
        for message in reversed(conversation_history or []):
            if isinstance(message, dict) and message.get('role') == 'assistant' and not message.get('tool_calls'):
                reply = message.get('content')
                if isinstance(reply, str) and reply.strip():
                    payload['previous_assistant_reply'] = reply
                    break
    result = _run(payload)
    if turn_id:
        with _LOCK:
            _TURN_SESSIONS[turn_id] = session_id
    parts = [part for part in (result['memory'], result['turnChecks'], _reminder(result['learning'])) if part]
    return {'context': '\n\n'.join(parts)} if parts else None


def after_tool(result=None, session_id='', turn_id='', tool_call_id='', duration_ms=0, **_):
    if not session_id or not tool_call_id or session_id in _CHILD_SESSIONS:
        return None
    parsed = None
    plain = False
    if isinstance(result, str):
        try:
            parsed = json.loads(result)
        except ValueError:
            plain = True
    can_remind = isinstance(parsed, dict) or plain
    response = _run({'phase': 'tool', 'session_id': session_id, 'turn_id': turn_id,
                     'tool_call_id': tool_call_id, 'duration_ms': duration_ms,
                     'can_remind': can_remind})
    reminder = _reminder(response['learning'])
    if not reminder:
        return None
    if isinstance(parsed, dict):
        parsed['_geppetto_learning_reminder'] = reminder
        return json.dumps(parsed, ensure_ascii=False)
    return result + '\n\n' + reminder


def after_turn(session_id='', turn_id='', **_):
    with _LOCK:
        # Hermes retains the turn ID when it rotates the session during inference.
        begin_session = _TURN_SESSIONS.pop(turn_id, None)
        if begin_session:
            _run({'phase': 'finish', 'session_id': begin_session, 'turn_id': turn_id})


def register(ctx):
    global _CTX
    _CTX = ctx
    ctx.register_hook('pre_llm_call', before_turn)
    ctx.register_hook('post_llm_call', after_turn)
    ctx.register_hook('transform_tool_result', after_tool)
