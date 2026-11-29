import type { AccountContextValue } from "../account/context"

export class AudioTestCapture {
  private tail: Uint8Array[] = []
  private bytes = 0
  private staged = 0
  private pending = 0
  private delivery: Promise<void> = Promise.resolve()
  private failure?: Error
  private closing?:Promise<number>
  private lastAt?:number
  private gaps:{offset:number;ms:number}[]=[]
  readonly limitMs: number
  private readonly api: AccountContextValue["api"]
  private readonly path: string
  private constructor(api: AccountContextValue["api"],path:string,limitMs:number) {
    this.limitMs = limitMs
    this.api=api
    this.path=path
  }

  static async start(api: AccountContextValue["api"],meeting:string,session:string) {
    const base=`/api/meetings/${meeting}/live-sessions/${session}/audio-test`
    const {id,limit_ms}=await api<{id:string;limit_ms:number}>(base,{method:"POST"})
    return new AudioTestCapture(api,base+"/"+id,limit_ms)
  }

  append(pcm:Uint8Array) {
    if (this.closing || this.failure || !pcm.length) return
    const remaining = this.limitMs * 32 - this.staged - this.bytes
    if (remaining <= 0) return
    pcm = pcm.subarray(0, remaining)
    if (this.pending>2*1024*1024) {
      this.failure=new Error("Test audio upload stalled")
      return
    }
    const now=performance.now()
    const gap=this.lastAt===undefined ? 0 : now-this.lastAt-pcm.length/32
    if(gap>200) this.gaps.push({offset:this.staged+this.bytes,ms:Math.round(gap)})
    this.lastAt=now
    for(let i=0;i<pcm.length;) {
      const length=Math.min(pcm.length-i,32000-this.bytes)
      this.tail.push(pcm.slice(i,i+length));this.bytes+=length;i+=length
      if(this.bytes>=32000) this.flush()
    }
  }

  private flush() {
    if (!this.bytes) return
    const data=this.tail,size=this.bytes,offset=this.staged,gaps=this.gaps
    this.tail=[];this.bytes=0;this.gaps=[];this.staged+=size;this.pending+=size
    this.delivery=this.delivery.then(async()=>{
      let binary=""
      for(const bytes of data) for(const value of bytes) binary+=String.fromCharCode(value)
      const body=JSON.stringify({offset,pcm:btoa(binary),gaps})
      for(let i=0;i<2;i++) {
        try {await this.api(this.path+"/chunk",{method:"POST",body});return}
        catch(error){if(i===1) throw error}
      }
    }).finally(()=>{this.pending-=size})
    void this.delivery.catch(()=>{this.failure=new Error("Test audio upload failed")})
  }

  finish() {
    if(!this.closing) {
      this.flush()
      this.closing=(async()=>{
        try {await this.delivery} finally {
          await this.api(this.path+"/stop",{method:"POST"})
        }
        if(this.failure) throw this.failure
        return this.staged/32000
      })()
    }
    return this.closing
  }
}
