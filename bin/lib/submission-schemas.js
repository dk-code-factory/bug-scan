'use strict';
const string={type:'string'}, integer={type:'integer'}, array=(items)=>({type:'array',items});
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const evidence=array(object({path:string,line:integer,end_line:integer,quote:string},['path','line','quote']));
const finding=object({title:string,line:{...integer,minimum:1},severity:{enum:['high','medium','low']},type:{enum:['performance']},detail:string,evidence:{},confidence:{type:'number'}},['title','severity','line','type']);
const findings=(keys)=>({type:'object',properties:Object.fromEntries(keys.map((k)=>[k,array(finding)])),required:keys,additionalProperties:false});
const triage=object({verdict:{enum:['real','false_positive','wontfix','unsure']},severity:string,severity_justification:string,type:string,fix_loc:{type:['integer','null']},note:string,evidence,issue_search:{type:'object'},issues:array({type:'object'})});
triage.properties.revised_title=string;
triage.properties.revised_detail=string;
triage.properties.reassessment=array(object({id:string,question:string,answer:{enum:['yes','no']},explanation:string},['answer']));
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
module.exports={discoveryBugs,findings,triage,review,alternatives,discovery,plan,assessment,audit};
