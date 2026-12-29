"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { identityFor, identityKey, reviewDecision, comparePackages, classifyBoardObservation } = require("../lib/publication-quality-review");
const { urlOutcome, shouldKeepReviewRow } = require("../lib/url-check-outcomes");
const row = (board="alpha", id="123", url=`https://job-boards.greenhouse.io/${board}/jobs/${id}`, title="Writer") => ({ATS:"greenhouse",CatalogSlug:board,RawJobId:id,URL:url,BoardURL:`https://job-boards.greenhouse.io/${board}`,Title:title});
const id=identityFor(row());
const old={identity:id,outcome:"confirmedInvalid",checkedAt:"2026-12-06T12:00:00Z"};
const current=(outcome="otherInconclusive")=>({identity:id,outcome,checkedAt:"2026-12-07T12:00:00Z"});
const c=(x,y,o)=>reviewDecision(x,y,o).classification;
const pub=(r,title=r.Title)=>({Title:title,Company:"Alpha","Apply Link":r.URL,"Work Arrangement":"Remote","Last Checked":"2026-12-07"});
const pkg=(topRows,finalRows,reviewRows=[])=>({packageId:"test",topRows,finalRows,reviewRows,references:{test:"synthetic"}});
for (const [name,outcome] of [["404 then 403","otherInconclusive"],["404 then 429","rateLimited"],["404 then network failure","otherInconclusive"],["410 then inconclusive","otherInconclusive"]]) test(name,()=>assert.equal(c(old,current(outcome)),"previously_invalid_requires_review"));
test("generic 200 is not a positive",()=>assert.equal(c(old,current("passed")),"positive_not_sufficient"));
test("a claimed posting-specific positive stays subject to verification",()=>assert.equal(c(old,current("passed"),{positiveProof:{kind:"provider_specific_posting",httpStatus:200,responsePostingId:identityKey(id),identity:id,reference:"fixture",sha256:"a".repeat(64),observedAt:"2026-12-07T12:01:00Z"}}),"positive_evidence_for_review"));
test("a claimed owner decision is not authenticated by this component",()=>assert.equal(c(old,current(),{ownerDecision:{action:"reviewed_clear",identity:id,reason:"reviewed",reference:"fixture",sha256:"a".repeat(64),decidedAt:"2026-12-07T12:01:00Z"}}),"claimed_owner_review_requires_verification"));
test("same id on a different board is separate",()=>assert.notEqual(identityKey(id),identityKey(identityFor(row("beta")))));
test("different posting at same URL is ambiguous",()=>assert.equal(identityFor(row("alpha","124",row().URL)),null));
test("different identity does not transfer invalidity",()=>assert.equal(c(old,{...current(),identity:identityFor(row("beta"))}),"different_posting_identity"));
test("incomplete identities cannot inherit historical invalidity",()=>{
  for (const identity of [{}, {provider:"greenhouse",board:"",postingId:"123",confidence:"provider_scoped"}, {provider:"greenhouse",board:"alpha",postingId:123,confidence:"provider_scoped"}, {provider:"greenhouse",board:"alpha",postingId:"123",confidence:"ambiguous"}, {provider:"greenhouse",board:"alpha",postingId:"123"}]) {
    assert.equal(identityKey(identity),null);
    assert.equal(c({...old,identity},{...current(),identity}),"identity_ambiguous");
  }
});
test("same posting with changed URL is one changed event",()=>{const a=row(),b=row("alpha","123",a.URL+"?source=new");const r=comparePackages(pkg([a],[pub(a)]),pkg([b],[pub(b)]));assert.equal(r.events.length,1);assert.equal(r.events[0].type,"changed");assert.ok(r.events[0].changes["Apply Link"]);});
test("same posting with changed title is one changed event",()=>{const a=row(),b=row("alpha","123",a.URL,"Editor");const r=comparePackages(pkg([a],[pub(a)]),pkg([b],[pub(b)]));assert.equal(r.events.length,1);assert.equal(r.events[0].type,"changed");assert.ok(r.events[0].changes.Title);});
test("complete board omission is distinct",()=>assert.equal(classifyBoardObservation({status:"success",complete:true,identities:[]},id),"complete_board_omission"));
test("failed and incomplete boards cannot establish omission",()=>{assert.equal(classifyBoardObservation({status:"failed",complete:true,identities:[]},id),"failed_or_incomplete");assert.equal(classifyBoardObservation({status:"success",complete:false,identities:[]},id),"failed_or_incomplete");});
test("disappearance and later reappearance retains supplemental prior review",()=>{const a=row(), p=pub(a), prev={...p,UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 404",UrlCheckHttpStatus:"404",UrlCheckCheckedAt:old.checkedAt}, now={...p,UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 403",UrlCheckHttpStatus:"403",UrlCheckCheckedAt:current().checkedAt};const r=comparePackages(pkg([a],[],[prev]),pkg([a],[p],[now]));assert.equal(r.events[0].review.classification,"previously_invalid_requires_review");assert.equal(r.events[0].type,"added");});
test("missing and conflicting evidence are not a clearance",()=>{assert.equal(c(null,current()),"prior_evidence_missing");assert.equal(c(old,null),"missing_current_evidence");let a=row(),p=pub(a), check={...p,UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 404",UrlCheckOutcome:"passed",UrlCheckHttpStatus:"404",UrlCheckCheckedAt:old.checkedAt};let now={...p,UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 403",UrlCheckHttpStatus:"403",UrlCheckCheckedAt:current().checkedAt};assert.equal(comparePackages(pkg([a],[],[check]),pkg([a],[p],[now])).events[0].review.classification,"conflicting_evidence");});
test("timestamps must establish order",()=>{assert.equal(c(old,{...current(),checkedAt:old.checkedAt}),"evidence_order_unresolved");assert.equal(c(old,{...current(),checkedAt:"2026-12-05"}),"evidence_order_unresolved");assert.equal(c(old,{...current(),checkedAt:""}),"evidence_order_unresolved");});
test("output order is independent of input order",()=>{const a=row("alpha","123"),b=row("beta","456");let x=pkg([a,b],[pub(a),pub(b)]), y=pkg([],[]);assert.deepEqual(comparePackages(x,y),comparePackages(pkg([b,a],[pub(b),pub(a)]),y));});
test("duplicate unresolved URL events have deterministic tie ordering",()=>{
  const a=row(), left={...pub(a),Title:"Writer"}, right={...pub(a),Title:"Editor"};
  const previous=pkg([a,a],[left,right]), reversed=pkg([a,a],[right,left]), next=pkg([],[]);
  assert.equal(comparePackages(previous,next).events.length,2);
  assert.deepEqual(comparePackages(previous,next),comparePackages(reversed,next));
});
test("current confirmed invalid keeps existing semantics",()=>{assert.equal(c(old,current("confirmedInvalid")),"current_confirmed_invalid");assert.equal(shouldKeepReviewRow({UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 404"},true),false);assert.equal(shouldKeepReviewRow({UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 403"},true),true);assert.equal(urlOutcome({UrlCheckStatus:"Rate Limited",UrlCheckHttpStatus:"429"}),"rateLimited");});
test("no previous invalid preserves current behavior",()=>assert.equal(c({...old,outcome:"passed"},current()),"no_prior_confirmed_invalid"));
test("real URL outcome classifications feed the matrix",()=>{
  const first={...old,outcome:urlOutcome({UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 410",UrlCheckHttpStatus:"410"})};
  assert.equal(first.outcome,"confirmedInvalid");
  for (const check of [{UrlCheckStatus:"Bad",UrlCheckIssue:"HTTP 403",UrlCheckHttpStatus:"403"},{UrlCheckStatus:"Rate Limited",UrlCheckHttpStatus:"429"},{UrlCheckStatus:"Timeout",UrlCheckIssue:"Timed out"}]) {
    assert.equal(c(first,{...current(),outcome:urlOutcome(check)}),"previously_invalid_requires_review");
  }
});
test("report includes board disposition only when supplied",()=>{
  const a=row(),before=pkg([a],[pub(a)]),after=pkg([],[]);
  after.boardObservations={ [JSON.stringify([id.provider,id.board])]:{status:"success",complete:true,identities:[],reference:"fixture",sha256:"a".repeat(64)} };
  const event=comparePackages(before,after).events[0];assert.equal(event.sourceSnapshotDisposition,"complete_board_omission");assert.match(event.boardEvidence.authority,/independent verification/);
  after.boardObservations[JSON.stringify([id.provider,id.board])].complete=false;
  assert.equal(comparePackages(before,after).events[0].sourceSnapshotDisposition,"failed_or_incomplete");
});
test("comparison does not mutate its input",()=>{
  const a=row(),before=pkg([a],[pub(a)]),after=pkg([],[]),snapshot=JSON.stringify([before,after]);comparePackages(before,after);assert.equal(JSON.stringify([before,after]),snapshot);
});
test("the comparator does not claim to verify supplied package acceptance",()=>{
  assert.equal(comparePackages(pkg([],[]),pkg([],[])).acceptanceStatus,"not_assessed_by_comparison");
});
test("Greenhouse path must belong to the stated board",()=>assert.equal(identityFor(row("alpha","123","https://job-boards.greenhouse.io/beta/jobs/123")),null));
test("custom Greenhouse URL requires a scoped official board and exact job selector",()=>{
  const a=row("alpha","123","https://employer.example/jobs/123?gh_jid=123");
  assert.equal(identityFor(a).postingId,"123");
  assert.equal(identityFor({...a,BoardURL:"https://job-boards.greenhouse.io/beta"}),null);
  assert.equal(identityFor({...a,URL:"https://employer.example/jobs/123"}),null);
});
