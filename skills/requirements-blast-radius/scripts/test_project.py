"""Check project installation and global/project hook coexistence."""
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('installer', HERE/'install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

class ProjectChecks(unittest.TestCase):
    def test_install_updates_skills_and_preserves_settings_without_injecting_context(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); (root/'.git').mkdir()
            for name in ['.claude/settings.json', '.codex/hooks.json']:
                target = root/name; target.parent.mkdir(parents=True)
                target.write_text(json.dumps({'model':'keep','hooks':{'UserPromptSubmit':[{'hooks':[
                    {'type':'command','command':'keep'},
                    {'type':'command','command':'bun "C:/fixture/skills/requirements-blast-radius/scripts/prompt-hook.cjs" --client claude'},
                    {'type':'command','command':'bun -e "fixture" -- --client codex --requirements-project-hook'}
                ]}],'Stop':[]}}))
            installer.install_project(HERE.parent,root,root/'backups')
            installer.install_project(HERE.parent,root,root/'backups')
            self.assertEqual((root/'.agents/skills/requirements-blast-radius/SKILL.md').read_bytes(),(HERE.parent/'SKILL.md').read_bytes())
            self.assertTrue((root/'.claude/skills/requirements-blast-radius/SKILL.md').is_file())
            for name in ['.claude/settings.json', '.codex/hooks.json']:
                settings = json.loads((root/name).read_text())
                self.assertEqual(settings['model'],'keep')
                self.assertEqual(settings['hooks']['Stop'],[])
                self.assertEqual(settings['hooks']['UserPromptSubmit'],[{'hooks':[{'type':'command','command':'keep'}]}])
            for client in ['claude','codex']:
                home = root/client; home.mkdir()
                settings = home/('settings.json' if client=='claude' else 'hooks.json')
                settings.write_text(json.dumps({'hooks':{'UserPromptSubmit':[{'hooks':[{'type':'command','command':'keep'}]}]}}))
                installer.install(HERE.parent,home,client,root/('backup-'+client))
                self.assertEqual(json.loads(settings.read_text())['hooks']['UserPromptSubmit'],[{'hooks':[{'type':'command','command':'keep'}]}])
                self.assertFalse((home/'skills/requirements-blast-radius/scripts/prompt-hook.cjs').exists())

    def test_claude_entry_file_link_preserves_canonical_content(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); (root/'.git').mkdir()
            installer.install_project(HERE.parent,root,root/'backups')
            entry=root/'.claude/skills/requirements-blast-radius/SKILL.md'
            canonical=root/'.agents/skills/requirements-blast-radius/SKILL.md'
            entry.unlink()
            try:
                os.symlink(canonical,entry)
            except OSError as error:
                self.skipTest('File symlink unavailable: '+str(error))
            installer.install_project(HERE.parent,root,root/'backups')
            self.assertEqual(canonical.read_bytes(),(HERE.parent/'SKILL.md').read_bytes())

    def test_project_directory_link_cannot_overwrite_external_skill(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); repo=root/'repo'; repo.mkdir()
            external=root/'external'; external.mkdir(); (external/'SKILL.md').write_text('External original')
            entry=repo/'.claude/skills/requirements-blast-radius'; entry.parent.mkdir(parents=True)
            try:
                os.symlink(external,entry,target_is_directory=True)
            except OSError as error:
                self.skipTest('Directory symlink unavailable: '+str(error))
            with self.assertRaises(ValueError):
                installer.install_project(HERE.parent,repo,root/'backups')
            self.assertEqual((external/'SKILL.md').read_text(),'External original')

    def test_stale_temporary_links_preserve_skill_and_settings_targets(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); (root/'.git').mkdir()
            installer.install_project(HERE.parent,root,root/'backups')
            canonical=root/'.agents/skills/requirements-blast-radius/SKILL.md'
            entry=root/'.claude/skills/requirements-blast-radius/SKILL.md'
            settings=root/'.claude/settings.json'
            original=root/'original.json'; original.write_text('{"preserve":true}')
            settings.unlink(missing_ok=True)
            try:
                os.symlink(canonical,entry.with_name('SKILL.md.requirements-tmp'))
                os.symlink(original,settings.with_suffix('.json.requirements-tmp'))
            except OSError as error:
                self.skipTest('File symlink unavailable: '+str(error))
            installer.install_project(HERE.parent,root,root/'backups')
            self.assertEqual(canonical.read_bytes(),(HERE.parent/'SKILL.md').read_bytes())
            self.assertEqual(json.loads(original.read_text()),{'preserve':True})

    def test_project_cli_accepts_only_project_option(self):
        import sys
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder); (root/'.git').mkdir()
            result=subprocess.run([sys.executable,str(HERE/'install.py'),'--project',str(root)],text=True,capture_output=True,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertFalse((root/'.codex/hooks.json').exists())

    def test_provider_screen_without_key_respects_sharing_scope(self):
        from types import SimpleNamespace
        from unittest.mock import patch

        spec = importlib.util.spec_from_file_location('screen', HERE/'screen.py')
        screen = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(screen)
        origin = 'example/public-project'

        for scope in ('project', 'user', 'public'):
            with self.subTest(scope=scope), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                home = root/'home'
                request = root/'request.txt'
                output = root/'out.json'
                request.write_text('Implement feature', encoding='utf-8')
                screen.git(root, 'init', '-q')
                screen.git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                           'commit', '--allow-empty', '-qm', 'fixture')
                if scope == 'public':
                    screen.git(root, 'remote', 'add', 'origin', f'https://github.com/{origin}.git')
                else:
                    config = (root if scope == 'project' else home)/'.geppetto/config.json'
                    config.parent.mkdir(parents=True)
                    config.write_text('{"screen":{"shareSource":true}}', encoding='utf-8')

                args = SimpleNamespace(repo=str(root), ref='HEAD', request_file=str(request),
                                       output=str(output), cache=str(root/'cache'), chunk_chars=10,
                                       source_suffix=[], inventory_only=False, mode='decisions', model='fixture')
                github_response = BytesIO(json.dumps({'private': False, 'full_name': origin}).encode('utf-8'))
                with (
                    patch.dict(os.environ),
                    patch.object(Path, 'home', return_value=home),
                    patch.object(screen.urllib.request, 'urlopen', return_value=github_response) as lookup,
                    patch.object(screen, 'api') as provider,
                ):
                    os.environ.pop('OPENROUTER_API_KEY', None)
                    code = screen.run(args)
                    provider.assert_not_called()

                result = json.loads(output.read_text(encoding='utf-8'))
                self.assertFalse(result['complete'])
                self.assertIn('OPENROUTER_API_KEY', result['reason'])
                if scope == 'public':
                    self.assertEqual(code, 0)
                    self.assertTrue(result['skipped'])
                    lookup.assert_called_once()
                    self.assertEqual(lookup.call_args.args[0].full_url, f'https://api.github.com/repos/{origin}')
                else:
                    self.assertEqual(code, 1)
                    self.assertEqual((result['status'], result['stage']), ('failed', 'credentials'))
                    self.assertIn(f'{scope} scope', result['reason'])
                    lookup.assert_not_called()

if __name__=='__main__': unittest.main()
