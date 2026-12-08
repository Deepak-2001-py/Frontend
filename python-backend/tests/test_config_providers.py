"""config/app.yaml deployment switch on the Python side (same rules as the Node backend)."""
import copy
import re
import os
import sys

import pytest
import yaml

ROOT = os.path.join(os.path.dirname(__file__), '..')
sys.path[:0] = [ROOT]

from gradeant_common import config  # noqa: E402

SHIPPED = os.path.join(ROOT, '..', 'config', 'app.yaml')


def shipped():
    with open(SHIPPED, encoding='utf-8') as fh:
        return yaml.safe_load(fh)


@pytest.fixture()
def use_doc(monkeypatch, tmp_path):
    """Point the loader at an edited copy of the shipped file."""
    def write(doc, mode='production'):
        path = tmp_path / 'app.yaml'
        path.write_text(yaml.safe_dump(doc), encoding='utf-8')
        monkeypatch.setenv('APP_CONFIG_FILE', str(path))
        monkeypatch.setenv('APP_ENV', mode)
        monkeypatch.delenv('DATABASE_PROVIDER', raising=False)
        config.app_config.cache_clear()
    yield write
    config.app_config.cache_clear()


def test_aws_target_is_aws(use_doc):
    use_doc({**shipped(), 'deployment': 'aws'})
    assert config.providers() == config.AWS_PROVIDERS
    assert config.database() == 'dynamodb'


def test_shipped_file_selects_hybrid(use_doc):
    use_doc(shipped())
    assert config.providers()['database'] == 'supabase'


def test_missing_section_means_aws(use_doc):
    doc = shipped()
    doc.pop('deployment')
    doc.pop('deployments')
    use_doc(doc)
    assert config.database() == 'dynamodb'


def test_hybrid_selects_supabase_in_production_only(use_doc):
    doc = shipped()
    doc['deployment'] = 'hybrid'
    use_doc(doc)
    assert config.database() == 'supabase'
    assert config.providers()['grading'] == 'sqs'
    use_doc(doc, mode='development')
    assert config.database() == 'dynamodb'


def test_env_override_on_the_aws_target(use_doc, monkeypatch):
    use_doc({**shipped(), 'deployment': 'aws'})
    monkeypatch.setenv('DATABASE_PROVIDER', 'supabase')
    assert config.database() == 'supabase'  # an all-AWS deployment may move to Supabase
    monkeypatch.setenv('DATABASE_PROVIDER', 'mongodb')
    with pytest.raises(RuntimeError, match='DATABASE_PROVIDER must be one of dynamodb, supabase'):
        config.database()


def test_hybrid_is_supabase_only(use_doc, monkeypatch):
    doc = {**shipped(), 'deployment': 'hybrid'}
    use_doc(doc)
    monkeypatch.setenv('DATABASE_PROVIDER', 'supabase')
    assert config.database() == 'supabase'
    monkeypatch.setenv('DATABASE_PROVIDER', 'dynamodb')
    with pytest.raises(RuntimeError, match='deployment "hybrid" uses the Supabase database only; DATABASE_PROVIDER=dynamodb'):
        config.database()
    # …and nothing reaches a DynamoDB table on it.
    monkeypatch.delenv('DATABASE_PROVIDER')
    from gradeant_common import dynamo
    with pytest.raises(RuntimeError, match='DynamoDB is not used when database: supabase'):
        dynamo.table('assignments')


def test_shipped_file_is_hybrid_supabase(use_doc):
    """The repo's app.yaml is the live deployment: hybrid, Supabase only."""
    use_doc(shipped())
    assert shipped()['deployment'] == 'hybrid' and config.database() == 'supabase'


@pytest.mark.parametrize('mutate, message', [
    (lambda d: d.__setitem__('deployment', 'heroku'), 'deployment: "heroku" is not defined'),
    (lambda d: d['deployments']['hybrid']['providers'].__setitem__('database', 'mongodb'),
     'providers.database must be one of dynamodb, supabase'),
    (lambda d: d['deployments']['hybrid']['providers'].__setitem__('queue', 'kafka'), 'providers.queue: unknown provider'),
])
def test_mistakes_stop_startup(use_doc, mutate, message):
    doc = copy.deepcopy(shipped())
    mutate(doc)
    use_doc(doc)
    with pytest.raises(RuntimeError, match=message.replace('.', r'\.').replace('(', r'\(')):
        config.app_config()


def test_node_and_python_accept_the_same_values():
    """The two copies of the provider list must not drift."""
    node = open(os.path.join(ROOT, '..', 'backend', 'src', 'config', 'appConfig.js'), encoding='utf-8').read()
    for provider, values in config.PROVIDERS.items():
        assert f"{provider}: [{', '.join(repr(v) for v in values)}]" in node, provider


def test_feature_switch_names_and_defaults_match_node():
    """features (backend/CLASS_CODE_PLAN.md §1.6): the two copies must not drift."""
    node = open(os.path.join(ROOT, '..', 'backend', 'src', 'config', 'appConfig.js'), encoding='utf-8').read()
    js = 'export const FEATURES = { ' + ', '.join(f'{k}: {str(v).lower()}' for k, v in config.FEATURES.items()) + ' }'
    assert js in node


def test_features_follow_the_selected_target_and_are_validated(use_doc):
    doc = copy.deepcopy(shipped())
    doc['deployment'] = 'hybrid'
    use_doc(doc)
    assert config.features() == {'invites': False, 'classCodes': True, 'inviteLinks': True, 'pilot': True}
    assert config.is_enabled('classCodes') and not config.is_enabled('invites')
    doc = copy.deepcopy(shipped())
    doc['deployment'] = 'aws'
    del doc['deployments']['aws']['features']
    use_doc(doc)
    assert config.features() == config.FEATURES
    for mutate, message in [
        (lambda d: d['deployments']['hybrid']['features'].update(classcodes=True), 'features.classcodes: unknown feature'),
        (lambda d: d['deployments']['hybrid']['features'].update(invites='no'), 'features.invites must be true or false'),
    ]:
        bad = copy.deepcopy(shipped())
        mutate(bad)
        use_doc(bad)
        with pytest.raises(RuntimeError, match=message.replace('.', r'\.')):
            config.app_config()


def test_session_defaults_match_node():
    """session (backend/SESSION_PLAN.md): the two copies of the defaults must not drift."""
    import json
    import re
    node = open(os.path.join(ROOT, '..', 'backend', 'src', 'config', 'appConfig.js'), encoding='utf-8').read()
    block = re.search(r'export const SESSION_DEFAULTS = (\{.*?\n\})', node, re.S).group(1)
    js = re.sub(r'(\w+):', r'"\1":', block).replace("'", '"')
    js = re.sub(r',(\s*[}\]])', r'\1', js)
    assert json.loads(js) == config.SESSION_DEFAULTS


def test_session_settings_follow_the_selected_target(use_doc):
    doc = copy.deepcopy(shipped())
    doc['deployment'] = 'hybrid'
    use_doc(doc)
    assert config.session_settings() == {
        'idleMinutes': {'student': 30, 'teacher': 60, 'admin': 30},
        'warnSeconds': 60,
        'maxLifetimeHours': {'remember': 168, 'default': 12},
        'refresh': True,
    }
    doc['deployment'] = 'aws'
    use_doc(doc)
    assert config.session_settings()['refresh'] is False
    del doc['session']
    del doc['deployments']['aws']['session']
    use_doc(doc)
    assert config.session_settings() == config.SESSION_DEFAULTS


@pytest.mark.parametrize('mutate, message', [
    (lambda d: d['session']['idleMinutes'].update(parent=10), 'session.idleMinutes.parent: unknown'),
    (lambda d: d['session'].update(warnSeconds=5), 'session.warnSeconds must be a whole number from 10 to 600'),
    (lambda d: d['session'].update(refresh='yes'), 'session.refresh must be true or false'),
    (lambda d: d['session']['maxLifetimeHours'].update(default=True), 'maxLifetimeHours.default must be a whole number'),
    (lambda d: d['deployments']['hybrid'].update(session={'idleMinutes': {'admin': 1}}), 'deployments.hybrid.session.warnSeconds must be shorter'),
])
def test_session_mistakes_stop_startup(use_doc, mutate, message):
    doc = copy.deepcopy(shipped())
    mutate(doc)
    use_doc(doc)
    with pytest.raises(RuntimeError, match=re.escape(message)):
        config.app_config()
