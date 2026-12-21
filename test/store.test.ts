import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayStore } from '../src/store.js';
test('inbound DM upsert is idempotent',()=>{const dir=mkdtempSync(join(tmpdir(),'wa-gateway-'));const db=new GatewayStore(join(dir,'x.db'));const row={waMsgId:'m',chatJid:'c',senderJid:'s',text:'hi',receivedAt:'2026-01-01',status:'new'};db.saveDm(row);db.saveDm({...row,text:'changed'});assert.equal((db.db.prepare('SELECT count(*) AS n FROM inbound_dm').get() as {n:number}).n,1);assert.equal((db.db.prepare('SELECT text FROM inbound_dm').get() as {text:string}).text,'hi');db.close();rmSync(dir,{recursive:true});});
