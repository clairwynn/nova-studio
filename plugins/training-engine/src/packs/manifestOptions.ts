import {z} from 'zod';

const kind=z.enum(['object','array','string','integer','number','boolean','null']);
const key=z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,79}$/);
const scalar=z.union([z.string().max(4096),z.number().finite(),z.boolean(),z.null()]);
const rule=z.object({
  type:kind.optional(), title:z.string().max(120).optional(), description:z.string().max(600).optional(),
  properties:z.record(key,z.unknown()).optional(),required:z.array(key).max(128).optional(),
  additionalProperties:z.boolean().optional(),items:z.unknown().optional(),
  enum:z.array(scalar).min(1).max(128).optional(),const:scalar.optional(),default:z.unknown().optional(),
  minimum:z.number().finite().optional(),maximum:z.number().finite().optional(),
  minLength:z.number().int().min(0).max(4096).optional(),maxLength:z.number().int().min(0).max(4096).optional(),
  minItems:z.number().int().min(0).max(4096).optional(),maxItems:z.number().int().min(0).max(4096).optional(),
  '$schema':z.enum(['https://json-schema.org/draft/2020-12/schema','http://json-schema.org/draft-07/schema#']).optional(),
}).strict();
type Rule=z.infer<typeof rule>;

function fields(value:unknown):Record<string,unknown>|undefined {
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
}

function optionsRule(raw:unknown,depth:number):Rule {
  if(depth>10)throw new Error('options schema depth');
  const parsed=rule.parse(raw);
  const {properties={},required=[],items}=parsed;
  if(Object.keys(properties).length>128||new Set(required).size!==required.length||
    required.some(name=>!Object.hasOwn(properties,name))||
    (parsed.minimum??-Infinity)>(parsed.maximum??Infinity)||(parsed.minLength??0)>(parsed.maxLength??Infinity)||
    (parsed.minItems??0)>(parsed.maxItems??Infinity))throw new Error('invalid options schema bounds');
  for(const child of Object.values(properties))optionsRule(child,depth+1);
  if(items!==undefined)optionsRule(items,depth+1);
  if(parsed.default!==undefined)check(parsed,parsed.default,depth);
  return parsed;
}

function check(node:Rule,value:unknown,depth:number):void {
  if(depth>10)throw new Error('options value depth');
  const object=fields(value);
  const actual=value===null?'null':Array.isArray(value)?'array':object?'object':typeof value;
  if(node.type==='integer'?!Number.isSafeInteger(value):node.type&&node.type!==actual)
    throw new Error('invalid default type');
  if(node.enum&&!node.enum.some(entry=>Object.is(entry,value))||Object.hasOwn(node,'const')&&!Object.is(node.const,value))
    throw new Error('default outside preset choices');
  if(typeof value==='number'&&(value<(node.minimum??-Infinity)||value>(node.maximum??Infinity))||
    typeof value==='string'&&(value.length<(node.minLength??0)||value.length>(node.maxLength??Infinity))||
    Array.isArray(value)&&(value.length<(node.minItems??0)||value.length>(node.maxItems??Infinity)))throw new Error('default outside bounds');
  if(object){
    if(node.required?.some(name=>!Object.hasOwn(object,name)))throw new Error('missing default option');
    for(const [name,entry] of Object.entries(object)){
      const spec=node.properties?.[name];
      if(spec!==undefined)check(rule.parse(spec),entry,depth+1);
      else if(node.additionalProperties===false)throw new Error('unsupported default option');
    }
  }
  if(Array.isArray(value)&&node.items!==undefined)for(const entry of value)check(rule.parse(node.items),entry,depth+1);
}

export function validatePackOptions(raw:Record<string,unknown>,defaults:Record<string,unknown>):void {
  const parsed=optionsRule(raw,0);
  if(parsed.type&&parsed.type!=='object')throw new Error('options schema must describe an object');
  const blocked=['scriptMode','hooks','modelPackId','modelOverridePath','assets','resumeStatePath','initWeightsPath'];
  const optimizerType = fields(defaults.optimizer)?.type;
  if(blocked.some(name=>Object.hasOwn(defaults,name))||fields(defaults.saving)?.postExportCommand||
    (typeof optimizerType==='string'&&optimizerType.includes('.')))
    throw new Error('default may not request host execution');
  if(defaults.packOptions!==undefined||parsed.required?.length)check(parsed,defaults.packOptions??{},0);
}
