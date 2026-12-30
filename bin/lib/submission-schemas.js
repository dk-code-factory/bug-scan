'use strict';
const string={type:'string'}, integer={type:'integer'}, array=(items)=>({type:'array',items});
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const evidence=array(object({path:string,line:integer,end_line:integer,quote:string},['path','line','quote']));
const finding=object({title:string,line:{...integer,minimum:1},severity:{enum:['high','medium','low']},type:{enum:['performance']},detail:string,evidence:{},confidence:{type:'number'}},['title','severity','line','type']);
const findings=(keys)=>({type:'object',properties:Object.fromEntries(keys.map((k)=>[k,array(finding)])),required:keys,additionalProperties:false});
const triageIssueSearchEntry=object({status:{enum:['done','failed']},queries:array(string),error:string},['status','queries']);
function triageSchema(trackers=[]) {
  const list=Array.isArray(trackers) ? trackers : [];
  const base={verdict:{enum:['real','false_positive','wontfix','unsure']},severity:string,severity_justification:string,type:string,fix_loc:{type:['integer','null']},note:string,evidence,
    issue_search:list.length ? object(Object.fromEntries(list.map((tr)=>[tr,triageIssueSearchEntry])),list) : {type:'object'},
    issues:array(object({tracker:string,key:string,url:string},['tracker','key','url']))};
  const required=['verdict','severity','severity_justification','type','fix_loc','note','evidence',...(list.length ? ['issue_search','issues'] : [])];
  const s=object(base,required);
  s.properties.revised_title=string;
  s.properties.revised_detail=string;
  s.properties.reassessment=array(object({id:string,question:string,answer:{enum:['yes','no']},explanation:string},['answer']));
  return s;
}
const triage=triageSchema();
const discoveryBugs=array(object({title:string,detail:string,line:integer,end_line:integer,
  severity:{enum:['low','medium','high','critical']},severity_justification:string,category:string,
  evidence:{},confidence:{type:'number'},reassessment:triage.properties.reassessment,
  duplicate_check:object({answer:{enum:['yes','no']},of:string,explanation:string},['answer']),
  revised_title:string,revised_detail:string},['title','severity','severity_justification']));
const review=object({confirmation:{enum:['confirmed','rejected','inconclusive']},rationale:string,evidence,impact:string,impact_description:string},['confirmation','rationale','evidence']);
const alternatives=object({alternatives:array({type:'object'}),preferred:{type:['string','null']},selection_rationale:string,measurement:{}},['alternatives','preferred','selection_rationale']);
const discovery=object({targets:array({type:'object'}),paths:array({type:'object'}),areas:array({type:'object'}),reason:{...string,pattern:'\\S'}},['targets','paths','reason']);
const plan=object({include:array({}),exclude:array({}),units:array({}),groups:array({})},[]);
const assessment=object({...review.properties,confirmation:{enum:['confirmed','rejected']},...alternatives.properties},['confirmation','rationale','evidence','alternatives','preferred']);
const audit=object({paths:array(object({id:string,status:{enum:['validated','unsupported','unresolved']},reason:string,root_validated:{type:'boolean'},edges:array({type:'object'})},['id','reason','root_validated','edges']))});
module.exports={discoveryBugs,findings,triage,triageSchema,review,alternatives,discovery,plan,assessment,audit};
