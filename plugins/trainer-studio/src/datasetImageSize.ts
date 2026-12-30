type Size=[number,number];

export function datasetImageSize(prefix:Buffer,extension:string):Size|undefined{
  let size:Size|undefined;
  if(extension==='.png'&&prefix.length>=24)size=[prefix.readUInt32BE(16),prefix.readUInt32BE(20)];
  if(extension==='.gif'&&prefix.length>=10)size=[prefix.readUInt16LE(6),prefix.readUInt16LE(8)];
  if(extension==='.bmp'&&prefix.length>=26)size=[prefix.readInt32LE(18),Math.abs(prefix.readInt32LE(22))];
  if(extension==='.webp'&&prefix.length>=30){
    const encoding=prefix.toString('ascii',12,16);
    if(encoding==='VP8X')size=[prefix.readUIntLE(24,3)+1,prefix.readUIntLE(27,3)+1];
    else if(encoding==='VP8L'&&prefix[20]===0x2f){
      const lengths=prefix.readUInt32LE(21);
      size=[(lengths&16383)+1,((lengths>>>14)&16383)+1];
    }else if(encoding==='VP8 '&&prefix[23]===0x9d&&prefix[24]===1&&prefix[25]===0x2a){
      size=[prefix.readUInt16LE(26)&16383,prefix.readUInt16LE(28)&16383];
    }
  }
  if(extension==='.jpg'||extension==='.jpeg'){
    let offset=2;
    while(offset+4<prefix.length&&prefix[offset]===255){
      while(prefix[offset]===255)offset++;
      const marker=prefix[offset++];
      if(marker===undefined||marker===0xda||marker===0xd9||offset+2>prefix.length)break;
      const length=prefix.readUInt16BE(offset);
      if(length<2||offset+length>prefix.length)break;
      if(length>=7&&[0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){
        size=[prefix.readUInt16BE(offset+5),prefix.readUInt16BE(offset+3)];break;
      }
      offset+=length;
    }
  }
  return size&&size.every(n=>n>0&&n<=1_000_000)?size:undefined;
}

export function datasetPairPart(relative:string):{key:string;side:1|2}|undefined{
  const filename=relative.replace(/\\/gu,'/').replace(/\.[^./]+$/u,'');
  const named=/^(.*)_(src|tgt)$/iu.exec(filename);
  if(named)return {key:named[1]!.toLowerCase(),side:named[2]!.toLowerCase()==='src'?1:2};
  const split=/^(source|target)\/(.+)$/iu.exec(filename);
  if(split)return {key:split[2]!.toLowerCase(),side:split[1]!.toLowerCase()==='source'?1:2};
  return undefined;
}
