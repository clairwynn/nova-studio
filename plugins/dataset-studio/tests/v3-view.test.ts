import {expect,it} from 'vitest';
import {visibleTiles} from '../src/VirtualTiles.js';
import {splitCaption} from '../src/CaptionEditor.js';
import {itemKey} from '../src/albumTypes.js';

it('keeps a small window over a 10,000-item grid and covers the last row',()=>{
  const top=visibleTiles(10000,1200,720,0),middle=visibleTiles(10000,1200,720,96000);
  const last=visibleTiles(10000,1200,720,top.height-720);
  expect(top.start).toBe(0);
  expect(last.end).toBe(10000);
  expect(middle.start).toBeGreaterThan(2000);
  for(const frame of [top,middle,last]){
    expect(frame.end-frame.start).toBeLessThan(64);
    expect(frame.start%frame.cols).toBe(0);
  }
});
it('keeps punctuation on complete sentences, handles mixed commas and encodes nested names',()=>{
  expect(splitCaption('风吹过。猫抬起头！ A star. End.',true)).toEqual(['风吹过。','猫抬起头！','A star.','End.']);
  expect(splitCaption('sky，cloud, 夜色',false)).toEqual(['sky','cloud','夜色']);
  expect(Buffer.from(itemKey('原画/a b.png').slice(1),'base64url').toString()).toBe('原画/a b.png');
});
