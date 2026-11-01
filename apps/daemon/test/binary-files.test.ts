import {afterEach,expect,test} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PterodactylClient} from '../src/api/pterodactyl';
import {openWorkspace,readServerFile,readLocal,fetchFiles} from '../src/workspace';
const original=globalThis.fetch;
afterEach(()=>{globalThis.fetch=original;});
test('binary reads and fetches preserve exact bytes without forwarding panel credentials',async()=>{
 const root=mkdtempSync(join(tmpdir(),'binary-check-'));const ws=openWorkspace(root);mkdirSync(ws.filesDir);
 const bytes=new Uint8Array([80,75,3,4,0,255,128,10]);let downloads=0;
 globalThis.fetch=(async(url: string|URL,init?:RequestInit)=>{
  if(String(url).includes('/api/client/'))return Response.json({attributes:{url:'https://node.test/signed'}});
  expect(init?.headers).toBeUndefined();expect(init?.redirect).toBe('error');downloads++;return new Response(bytes);
 }) as unknown as typeof fetch;
 try{
  const client=new PterodactylClient('https://panel.test','private');
  const result=await readServerFile(client,'id',()=>ws,'plugin.jar');
  expect(result).toContain('Cached binary');expect(result).toContain('SHA256:');
  expect(new Uint8Array(readFileSync(join(ws.filesDir,'plugin.jar')))).toEqual(bytes);
  expect(readLocal(ws,'plugin.jar',{})).toContain('never read as text');
  expect(await fetchFiles(client,'id',ws,['another.jar'])).toEqual(['another.jar']);
  expect(new Uint8Array(readFileSync(join(ws.filesDir,'another.jar')))).toEqual(bytes);
  const fallback=await readServerFile(client,'id',()=>{throw Error('disk unavailable');},'plugin.jar');
  expect(fallback).toContain('Local binary cache unavailable');expect(downloads).toBe(3);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('denied binary download never fetches signed content',async()=>{
 let calls=0;globalThis.fetch=(async()=>{calls++;return new Response('denied',{status:403});}) as unknown as typeof fetch;
 await expect(new PterodactylClient('https://panel.test','key').readBinaryFile('id','plugin.jar')).rejects.toThrow('403');expect(calls).toBe(1);
});
