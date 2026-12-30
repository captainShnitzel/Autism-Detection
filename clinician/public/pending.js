"use strict";
// Persist submitted operations only. No video, event list, session token or key in storage.
// A unique slot per request prevents a second tab from overwriting the first tab's work.
class PendingEdits {
  static tag="gr-pending-v1/";
  static ttl=7*24*60*60*1000;
  static async open(encoded, storage=localStorage) {
    const raw=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    const key=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt","decrypt"]);
    const id=new Uint8Array(await crypto.subtle.digest("SHA-256",raw));
    const prefix=this.tag+btoa(String.fromCharCode(...id))+"/";
    return new PendingEdits(key,prefix,storage);
  }
  constructor(key,prefix,storage) {Object.assign(this,{key,prefix,storage});}
  async put(op) {
    const slot=this.prefix+op.requestId;
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const data=new TextEncoder().encode(JSON.stringify(op));
    const buffer=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:new TextEncoder().encode(slot)},this.key,data);
    this.storage.setItem(slot,JSON.stringify({expires:Date.now()+PendingEdits.ttl,
      iv:[...iv],data:btoa(String.fromCharCode(...new Uint8Array(buffer)))}));
  }
  remove(op) {this.storage.removeItem(this.prefix+op.requestId);}
  async read() {
    const list=[];
    for(let i=this.storage.length-1;i>=0;i--){
      const slot=this.storage.key(i);
      if(!slot?.startsWith(PendingEdits.tag))continue;
      const record=this.storage.getItem(slot);
      if(!record)continue;
      const value=JSON.parse(record);
      if(value.expires<=Date.now()){this.storage.removeItem(slot);continue;}
      if(!slot.startsWith(this.prefix))continue;
      const buffer=await crypto.subtle.decrypt({name:"AES-GCM",iv:new Uint8Array(value.iv),
        additionalData:new TextEncoder().encode(slot)},this.key,Uint8Array.from(atob(value.data),c=>c.charCodeAt(0)));
      const op=JSON.parse(new TextDecoder().decode(buffer));
      if(this.prefix+op.requestId!==slot)throw Error("Wrong operation");
      list.push(op);
    }
    return list.sort((a,b)=>a.revision-b.revision);
  }
}
