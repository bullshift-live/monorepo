import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { observeStage } from "../common/metrics";
import { wavFromPcm } from "./packet";

type Run = {id:string; owner:string; meeting:string; session:string; start:number; end:number; dir:string;
  size:number; busy:boolean; lastHash?:string; lastOffset?:number; closed:boolean; tracedBytes:number};
const limitMs = 10 * 60_000;
const bytesPerSecond = 32000; // Even G2 SDK: 16 kHz mono PCM16.
const hash = (data:Buffer) => createHash("sha256").update(data).digest("hex");

@Injectable()
export class LiveAudioTest {
  private runs:Run[]=[];
  private readonly logger=new Logger(LiveAudioTest.name);

  enabled(meeting:string) {
    const scope = process.env.LIVE_AUDIO_TEST_MEETING;
    return process.env.HOST==="127.0.0.1" && (scope === "*" || scope === meeting) &&
      isAbsolute(process.env.LIVE_AUDIO_TEST_DIR ?? "");
  }

  async start(owner:string,meeting:string,session:string) {
    if (!this.enabled(meeting)) throw new NotFoundException();
    const now=Date.now();
    this.runs=this.runs.filter(r=>r.end>now-15*60_000);
    if (this.runs.some(r=>!r.closed && r.end>now)) throw new ConflictException("A test recording is already active");
    const id=randomUUID(),dir=join(process.env.LIVE_AUDIO_TEST_DIR!,id);
    const run:Run={id,owner,meeting,session,start:now,end:now+limitMs,dir,size:0,busy:false,closed:false,tracedBytes:0};
    this.runs.push(run);
    try {
      await mkdir(dir,{recursive:true,mode:0o700});
      await writeFile(join(dir,"reference.wav"),wavFromPcm(Buffer.alloc(0),16000),{mode:0o600});
      await writeFile(join(dir,"session.json"),JSON.stringify({id,session,meeting,started_at:new Date(now),sample_rate:16000}),{mode:0o600});
      return {id,limit_ms:limitMs};
    } catch(error) {this.runs=this.runs.filter(r=>r!==run);throw error;}
  }

  private run(owner:string,meeting:string,session:string,id:string) {
    const run=this.runs.find(r=>r.owner===owner && r.meeting===meeting && r.session===session && r.id===id);
    if (!this.enabled(meeting) || !run) throw new NotFoundException();
    return run;
  }

  async append(owner:string,meeting:string,session:string,id:string,offset:number,encoded:string,gaps:unknown=[]) {
    const run=this.run(owner,meeting,session,id);
    if (!Number.isSafeInteger(offset) || offset<0 || typeof encoded!=="string" || encoded.length>100000) throw new BadRequestException();
    const pcm=Buffer.from(encoded,"base64");
    if (!pcm.length || pcm.length%2 || pcm.toString("base64")!==encoded || offset+pcm.length>limitMs/1000*bytesPerSecond) throw new BadRequestException();
    if(!Array.isArray(gaps) || gaps.length>128 || gaps.some(g=>!g || !Number.isSafeInteger(g.offset) ||
      g.offset<offset || g.offset>offset+pcm.length || !Number.isSafeInteger(g.ms) || g.ms<0)) throw new BadRequestException();
    const digest=hash(pcm);
    if (run.lastOffset===offset && run.lastHash===digest) return {bytes:run.size};
    if (run.busy || run.closed || Date.now()>run.end+15000 || run.size!==offset) throw new ConflictException("Test capture is closed or out of sequence");
    run.busy=true;
    try {
      const file=await open(join(run.dir,"reference.wav"),"r+");
      const size=offset+pcm.length;
      try {
        let written=0;
        while(written<pcm.length) written+=(await file.write(pcm,written,pcm.length-written,44+offset+written)).bytesWritten;
        const header=wavFromPcm(Buffer.alloc(0),16000);
        header.writeUInt32LE(size+36,4);header.writeUInt32LE(size,40);
        await file.write(header,0,44,0);
      } finally {await file.close();}
      if(gaps.length) await appendFile(join(run.dir,"capture-gaps.ndjson"),
        gaps.map(g=>JSON.stringify({offset:g.offset,gap_ms:g.ms})).join("\n")+"\n",{mode:0o600});
      run.size=size;run.lastOffset=offset;run.lastHash=digest;
      return {bytes:size};
    } finally {run.busy=false;}
  }

  async stop(owner:string,meeting:string,session:string,id:string) {
    const run=this.run(owner,meeting,session,id);
    if(run.busy) throw new ConflictException("Reference upload is in progress");
    run.end=Math.min(run.end,Date.now());run.closed=true;
    await writeFile(join(run.dir,"end.json"),JSON.stringify({ended_at:new Date(run.end),reference_bytes:run.size}),{mode:0o600});
    return {bytes:run.size};
  }

  // Retried and lookahead jobs can arrive after stop. Bind to the packet's queue time.
  async transcribe(job:{meeting_id?:string|null;session_id:string;request_id:string;created_at?:Date},wav:Buffer,call:()=>Promise<string>,sourceWav?:Buffer) {
    const time=job.created_at?.getTime();
    const run=time && this.runs.find(r=>r.meeting===job.meeting_id && r.session===job.session_id && time>=r.start && time<=r.end);
    const traceBytes=wav.length+(sourceWav?.length ?? 0);
    if(!run || !this.enabled(run.meeting) || run.tracedBytes+traceBytes>64*1024*1024) return call();
    run.tracedBytes+=traceBytes;
    const file=join(run.dir,`stt-${randomUUID()}`);
    const begin=Date.now();
    let outcome:"ok"|"error"="error",text:string|undefined;
    try {text=await call();outcome="ok";return text;}
    finally {
      try {
        await writeFile(file+".wav",wav,{mode:0o600});
        if(sourceWav) await writeFile(file+".source.wav",sourceWav,{mode:0o600});
        await writeFile(file+".json",JSON.stringify({request_id:job.request_id,queued_at:job.created_at,
          started_at:new Date(begin),elapsed_ms:Date.now()-begin,pcm_sha256:hash(wav.subarray(44)),outcome,text}),{mode:0o600});
        observeStage("live_audio_test_write","ok",Date.now()-begin);
      } catch {
        observeStage("live_audio_test_write","error",Date.now()-begin);
        this.logger.warn({event:"live_audio_test_write",outcome:"error",operation_id:run.id});
      }
    }
  }
}
