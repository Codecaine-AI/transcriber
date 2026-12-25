import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import uuid

sys.path.insert(0, str(Path(__file__).parent))
from archive import Archive, safe_id


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)
        self.archive = Archive(self.base/'archive', self.base/'cache')

    def tearDown(self):
        self.archive.db.close()
        self.temp.cleanup()

    def test_large_audio_null_dates_all_fields_and_dictionary_survive(self):
        source=self.base/'flow.sqlite'
        db=sqlite3.connect(source)
        db.executescript('''create table History(transcriptEntityId text, timestamp text, asrText text,
            formattedText text, editedText text, audio blob, opusChunks text, builtInAudio blob,
            customInteger integer, customReal real, extraPayload blob, additionalContext text);
            create table Dictionary(phrase text, customField blob);''')
        uid=str(uuid.uuid4())
        audio=b'RIFF'+b'0'* (9*1024*1024)
        db.execute('insert into History values(?,?,?,?,?,?,?,?,?,?,?,?)',
            (uid,None,'raw words','Clean words.','user edit',audio,'[1,2]',b'unknown',47,1.25,b'\xff\x00','{"x": 5}'))
        db.execute('insert into History(transcriptEntityId, timestamp, asrText) values(?,?,?)',(None,None,'orphan transcript'))
        db.execute('insert into Dictionary values(?,?)',('custom',b'\x00\xff'))
        db.commit();db.close()
        before=hashlib.sha256(source.read_bytes()).hexdigest()
        self.assertEqual(self.archive.import_sqlite(source),2)
        m=self.archive.load('wispr-flow',uid)
        self.assertIsNone(m['timestamp'])
        self.assertEqual(m['text']['raw'],'raw words')
        self.assertEqual(m['text']['clean'],'Clean words.')
        wav=next(a for a in m['artifacts'] if a['kind']=='audio')
        self.assertEqual(wav['bytes'],len(audio))
        self.assertEqual(wav['sha256'],hashlib.sha256(audio).hexdigest())
        folder=self.archive.record_dir('wispr-flow',uid)
        v=json.loads((folder/m['source_versions'][0]['path']).read_text())['values']
        self.assertEqual(v['customInteger'],{'type':'integer','value':47})
        self.assertEqual(v['extraPayload'],{'type':'blob','base64':'/wA='})
        self.assertEqual(v['additionalContext']['value'],'{"x": 5}')
        self.assertEqual(v['builtInAudio']['bytes'],7)
        self.assertEqual(before,hashlib.sha256(source.read_bytes()).hexdigest())
        orphan=self.archive.load('wispr-flow','missing-id:flow.sqlite:2')
        self.assertEqual(orphan['text']['raw'],'orphan transcript')
        self.assertEqual(self.archive.import_sqlite(source),2)
        self.assertEqual(len(self.archive.load('wispr-flow',uid)['source_versions']),1)
        self.assertEqual(self.archive.verify()['records'],2)
        self.assertEqual(len(list((self.archive.root/'sources/wispr-flow').glob('dictionary-*.json'))),1)

    def test_media_versions_and_transcriber_updates_are_retained(self):
        uid=str(uuid.uuid4());source=self.base/'transcriber';folder=source/'generations'/uid;folder.mkdir(parents=True)
        audio=b'audio bytes'
        (folder/'inference.wav').write_bytes(audio)
        native={'id':uid,'status':'completed','mode':'dictation','createdAt':'2026-09-16T12:00:00Z',
            'rawText':'raw','finalText':'Clean.','device':{'id':'my-mac'},
            'inferenceAudio':{'filename':'inference.wav'},'settings':{'language':'en'}}
        p=folder/'metadata.json';p.write_text(json.dumps(native))
        self.assertEqual(self.archive.sync_transcriber(source),1)
        self.assertEqual(self.archive.sync_transcriber(source),0)
        native['delivery']={'status':'inserted'};p.write_text(json.dumps(native))
        self.assertEqual(self.archive.sync_transcriber(source),1)
        m=self.archive.load('transcriber',uid)
        self.assertEqual(len(m['source_versions']),2)
        self.assertEqual(len(m['artifacts']),1)
        p.unlink()
        self.archive.sync_transcriber(source)
        self.assertEqual(self.archive.verify()['records'],1)
        self.assertEqual(self.archive.load('transcriber',uid)['text']['raw'],'raw')

    def test_export_integrity_metadata_and_original_files_are_preserved(self):
        root=self.base/'export';record=root/'records/unknown/unknown/unknown/x';record.mkdir(parents=True)
        uid=str(uuid.uuid4());audio=b'x'*(9*1024*1024)
        (record/'audio.wav').write_bytes(audio)
        (record/'raw_transcript.txt').write_text('source raw')
        metadata={'id':uid,'text':{'asr':'source raw','formatted':'Clean text'},'timestamps':{'timestamp_utc':None},
            'context':{'app':'test app'},'integrity':{'source_row_sha256':'original hash'},
            'files':{'audio':'audio.wav','raw_transcript':'raw_transcript.txt'},
            'media':{'audio':{'sha256':hashlib.sha256(audio).hexdigest()}}}
        (record/'metadata.json').write_text(json.dumps(metadata))
        (root/'manifest.json').write_text('{"counts":{"records":1}}')
        self.assertEqual(self.archive.import_wisprsync(root),1)
        m=self.archive.load('wispr-flow',uid)
        version=self.archive.record_dir('wispr-flow',uid)/m['source_versions'][0]['path']
        self.assertEqual(json.loads(version.read_text()),metadata)
        self.assertTrue(self.archive.verify()['passed'])
        artifact=self.archive.record_dir('wispr-flow',uid)/m['artifacts'][0]['path']
        artifact.write_bytes(b'corruption')
        with self.assertRaisesRegex(ValueError,'integrity'):
            self.archive.verify()

    def test_failed_transcriber_copy_is_retried_and_cache_is_rebuildable(self):
        uid=str(uuid.uuid4());source=self.base/'transcriber';folder=source/'generations'/uid;folder.mkdir(parents=True)
        m={'id':uid,'status':'completed','createdAt':'2026-09-16T12:00:00Z','rawText':'raw',
            'finalText':'clean','inferenceAudio':{'filename':'inference.wav'}}
        (folder/'metadata.json').write_text(json.dumps(m))
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.archive.sync_transcriber(source),0)
        self.assertEqual(self.archive.state,{})
        self.assertIn(uid,self.archive.summary()['error'])
        (folder/'inference.wav').write_bytes(b'audio')
        self.assertEqual(self.archive.sync_transcriber(source),1)
        self.assertIsNone(self.archive.summary()['error'])
        self.archive.db.execute('delete from records');self.archive.db.commit()
        self.archive.reindex()
        self.assertEqual(self.archive.summary()['sources'][0]['records'],1)

    def test_verify_accepts_carriage_returns_and_catches_a_changed_line_ending(self):
        uid=str(uuid.uuid4())
        m=self.archive.load('transcriber',uid)
        m.update(status='completed',text={'raw':'one\rtwo','clean':'one\r\ntwo'})
        self.archive.save(m)
        self.assertEqual(self.archive.verify()['records'],1)
        (self.archive.record_dir('transcriber',uid)/'clean.txt').write_bytes(b'one\ntwo')
        with self.assertRaisesRegex(ValueError,'differs'):
            self.archive.verify()

    def test_drain_status_matches_what_the_worker_archived(self):
        repo=self.base/'repo';source=repo/'.local/server';takes=source/'generations'
        def take(name,text):
            (takes/name).mkdir(parents=True,exist_ok=True)
            (takes/name/'metadata.json').write_text(text)
        def drain():
            result=subprocess.run([sys.executable,str(Path(__file__).parent/'migrate-sotto.py'),'--transcripts',str(self.archive.root),
                '--repo',str(repo),'--cache',str(self.archive.cache),'--launch-agents',str(self.base/'agents'),
                'drain-status','--namespace','transcriber'],capture_output=True,text=True)
            status=json.loads(result.stdout)
            return result.returncode,status['unarchived'],status['unreadable']
        uid=str(uuid.uuid4())
        native={'id':uid,'status':'completed','createdAt':'2026-09-16T12:00:00Z','rawText':'raw','finalText':'Clean.'}
        take(uid,json.dumps(native))
        self.assertEqual(drain(),(1,1,0))
        self.archive.sync_transcriber(source)
        self.assertEqual(drain(),(0,0,0))
        # The server moves a corrupt take aside under these names, and the worker never copies it.
        take(str(uuid.uuid4()).upper()+'.quarantined','{bad')
        take(str(uuid.uuid4()).upper()+'.quarantined-2',json.dumps(native))
        self.assertEqual(drain(),(0,0,0))
        # Any other folder that is not a readable take still blocks the drain.
        take('unknown','{bad')
        self.assertEqual(drain(),(1,0,1))
        native['finalText']='A longer text.';take(uid,json.dumps(native))
        self.assertEqual(drain(),(1,1,1))

    def write_take(self,source,uid,text='Clean.',audio=b'audio',**extra):
        folder=source/'generations'/uid;folder.mkdir(parents=True,exist_ok=True)
        native={'id':uid,'status':'completed','createdAt':'2026-09-16T12:00:00Z','rawText':'raw','finalText':text,
            'inferenceAudio':{'filename':'inference.wav'},**extra}
        if audio is not None:(folder/'inference.wav').write_bytes(audio)
        (folder/'metadata.json').write_text(json.dumps(native))

    def archived_text(self,uid):
        return (self.archive.record_dir('transcriber',uid)/'clean.txt').read_text()

    def saved_state(self):
        return json.loads(self.archive.state_path.read_text())

    def test_sync_copies_new_changed_retried_and_lost_takes_beside_unchanged_ones(self):
        source=self.base/'transcriber'
        same,edited,failed,lost,new=(str(uuid.uuid4()) for _ in range(5))
        for uid in (same,edited,lost):self.write_take(source,uid)
        self.write_take(source,failed,audio=None)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.archive.sync_transcriber(source),3)
            self.assertEqual(self.archive.sync_transcriber(source),0)
        self.write_take(source,new,'A new take.')
        self.write_take(source,edited,'A longer edited take.')
        (source/'generations'/failed/'inference.wav').write_bytes(b'late audio')
        shutil.rmtree(self.archive.record_dir('transcriber',lost))
        self.assertEqual(self.archive.sync_transcriber(source),4)
        self.assertEqual([self.archived_text(uid) for uid in (same,edited,failed,lost,new)],
            ['Clean.','A longer edited take.','Clean.','Clean.','A new take.'])
        self.assertIsNone(self.archive.last_error)
        self.assertEqual(self.archive.sync_transcriber(source),0)

    def test_idle_sync_leaves_the_state_file_alone_and_repairs_a_bad_one(self):
        source=self.base/'transcriber';path=self.archive.state_path
        self.write_take(source,str(uuid.uuid4()))
        self.archive.sync_transcriber(source)
        good=self.saved_state();self.assertEqual(len(good),1)
        before=path.stat()
        self.archive.sync_transcriber(source)
        self.assertEqual((path.stat().st_ino,path.stat().st_mtime_ns),(before.st_ino,before.st_mtime_ns))
        def replaced():
            # The same size and mtime: only the file itself is another one.
            info=path.stat();other=path.with_name('other');other.write_text('{}'.ljust(info.st_size))
            os.utime(other,ns=(info.st_atime_ns,info.st_mtime_ns));other.replace(path)
        for name,spoil in [('damaged',lambda:path.write_text('{bad')),('missing',path.unlink),('replaced',replaced)]:
            with self.subTest(name):
                spoil()
                self.assertEqual(self.archive.sync_transcriber(source),0)
                self.assertEqual(self.saved_state(),good)

    def test_state_replaced_by_a_second_writer_right_after_our_write_is_written_again(self):
        source=self.base/'transcriber';path=self.archive.state_path
        self.write_take(source,str(uuid.uuid4()))
        real=os.replace
        def then_second_writer(src,dst):
            real(src,dst)
            if Path(dst)==path:
                other=path.with_name('other');other.write_text('{}');real(other,path)
        with mock.patch('os.replace',then_second_writer):
            self.archive.sync_transcriber(source)
        self.assertEqual(self.saved_state(),{})
        self.archive.sync_transcriber(source)
        self.assertEqual(len(self.saved_state()),1)

    def test_failed_state_write_is_retried_by_the_next_idle_sync(self):
        source=self.base/'transcriber';path=self.archive.state_path
        self.write_take(source,str(uuid.uuid4()))
        self.archive.sync_transcriber(source)
        self.write_take(source,str(uuid.uuid4()))
        real=os.replace
        def disk_full(src,dst):
            if Path(dst)==path:raise OSError('disk full')
            real(src,dst)
        with mock.patch('os.replace',disk_full),self.assertRaisesRegex(OSError,'disk full'):
            self.archive.sync_transcriber(source)
        self.assertEqual(len(self.saved_state()),1)
        self.assertEqual(self.archive.sync_transcriber(source),0)
        self.assertEqual(len(self.saved_state()),2)

    def test_imported_take_is_skipped_until_its_metadata_changes(self):
        source=self.base/'transcriber';uid=str(uuid.uuid4())
        self.write_take(source,uid,importedSource={'provider':'wispr-flow','sourceID':uid})
        self.assertEqual(self.archive.sync_transcriber(source),0)
        with mock.patch.object(Path,'open',side_effect=OSError('read again')):
            self.assertEqual(self.archive.sync_transcriber(source),0)
        self.assertIsNone(self.archive.last_error)
        self.assertFalse(self.archive.record_dir('transcriber',uid).exists())
        # The same size and mtime as before: only the content changes.
        path=source/'generations'/uid/'metadata.json';before=path.stat()
        self.write_take(source,uid,'No longer imported.')
        path.write_text(path.read_text().ljust(before.st_size))
        os.utime(path,ns=(before.st_atime_ns,before.st_mtime_ns))
        self.assertEqual(path.stat().st_size,before.st_size)
        self.assertEqual(self.archive.sync_transcriber(source),1)
        self.assertEqual(self.archived_text(uid),'No longer imported.')

    def test_take_restored_after_an_imported_one_was_read_in_its_place_is_copied(self):
        source=self.base/'transcriber';uid=str(uuid.uuid4());folder=source/'generations'/uid
        self.write_take(source,uid)
        aside=self.base/'aside';real=Path.open;swapped=[]
        def open_during_swap(path,*args,**kwargs):
            if swapped or path!=folder.resolve()/'metadata.json':return real(path,*args,**kwargs)
            swapped.append(path);folder.rename(aside)
            self.write_take(source,uid,importedSource={'provider':'wispr-flow'})
            f=real(path,*args,**kwargs)
            shutil.rmtree(folder);aside.rename(folder)
            return f
        with mock.patch.object(Path,'open',open_during_swap):
            self.assertEqual(self.archive.sync_transcriber(source),0)
        self.assertEqual(self.archive.sync_transcriber(source),1)
        self.assertEqual(self.archived_text(uid),'Clean.')

    def test_identifiers_cannot_escape_record_directory(self):
        for identifier in ['../../outside',None,'','source-'+ 'a'*64]:
            p=self.archive.record_dir('wispr-flow',identifier)
            self.assertTrue(p.is_relative_to(self.archive.root/'records/wispr-flow'))
            self.assertEqual(safe_id(safe_id(identifier)),safe_id(identifier))


class ViewerTests(unittest.TestCase):
    def test_search_pagination_media_ranges_and_local_access(self):
        import select
        import subprocess
        import socket
        import urllib.request
        import urllib.error
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);root=base/'archive';cache=base/'cache';data=base/'transcriber';data.mkdir()
            a=Archive(root,cache)
            evidence=root/'sources'/'dictionary.json'
            evidence.parent.mkdir()
            evidence.write_text('{"rows": []}')
            for n in range(55):
                m=a.load('transcriber',str(uuid.uuid4()))
                m.update(timestamp='2026-09-16T12:00:00Z',text={'raw':f'raw {n}', 'clean':f'clean {n}'},status='completed')
                if n==54:
                    folder=a.record_dir('transcriber',m['id'])
                    artifact=a.blob(folder,io.BytesIO(b'RIFF0123456789'),'audio','.wav','sample.wav')
                    a.add_artifact(m,artifact);file_path=folder.relative_to(root.resolve()).as_posix()+'/'+artifact['path']
                    wanted=m['source']+'/'+m['id']
                a.save(m)
            a.commit();a.db.close()
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
            process=subprocess.Popen([sys.executable,str(Path(__file__).parent/'archive.py'),'--root',str(root),'--cache',str(cache),'serve','--transcriber-data',str(data),'--port',str(port)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
            address=f'http://127.0.0.1:{port}'
            try:
                # The viewer prints this line after it binds the port, so the first request never races the start.
                # A viewer that hangs before the line fails here instead of hanging the suite.
                ready,_,_=select.select([process.stdout],[],[],10)
                self.assertTrue(ready,'Viewer printed no ready line within 10 s')
                self.assertEqual(process.stdout.readline().strip(),f'Transcript data viewer: {address}')
                with urllib.request.urlopen(address+'/api/summary',timeout=2) as response:summary=json.load(response)
                self.assertEqual(summary['sources'][0]['records'],55)
                with urllib.request.urlopen(address+'/api/dataset') as response:dataset=json.load(response)
                self.assertEqual(dataset['dataset']['format'],'codecaine-transcripts')
                self.assertEqual(dataset['source_files'][0]['path'],'sources/dictionary.json')
                with urllib.request.urlopen(address+'/files/sources/dictionary.json') as response:
                    self.assertEqual(json.load(response),{'rows':[]})
                with urllib.request.urlopen(address+'/api/records') as response:page=json.load(response)
                self.assertEqual(page['total'],55);self.assertEqual(len(page['items']),50)
                with urllib.request.urlopen(address+'/api/records?q=raw%2054') as response:result=json.load(response)
                self.assertEqual(result['items'][0]['key'],wanted)
                req=urllib.request.Request(address+'/files/'+file_path,headers={'Range':'bytes=4-7'})
                with urllib.request.urlopen(req) as response:
                    self.assertEqual(response.status,206);self.assertEqual(response.read(),b'0123')
                for headers in [{'Host':'attacker.example'},{'Origin':'https://attacker.example'}]:
                    with self.assertRaises(urllib.error.HTTPError) as error:
                        urllib.request.urlopen(urllib.request.Request(address+'/api/summary',headers=headers))
                    self.assertEqual(error.exception.code,403)
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(address+'/files/%2E%2E/%2E%2E/etc/passwd')
                self.assertEqual(error.exception.code,404)
                # The cache index exists next to the archive root, so only the records/ and sources/ guard refuses it.
                self.assertTrue((cache/'index.sqlite').is_file())
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(address+'/files/%2E%2E/cache/index.sqlite')
                self.assertEqual(error.exception.code,404)
            finally:
                process.terminate();process.wait(timeout=5);process.stdout.close();process.stderr.close()

if __name__=='__main__':unittest.main()
