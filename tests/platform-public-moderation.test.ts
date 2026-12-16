import assert from 'node:assert/strict';
import test from 'node:test';
import * as moderation from '../ai/accountModeration';
import { moderateAccountInputs,moderateAccountRequest,moderateAccountResponse,moderationInputs } from '../ai/accountModeration';
import { accountPolicyError, accountPolicyFetch, withAccountAiOperation } from '../ai/accountPolicy';

test('actual moderation input/output checks block flagged and unavailable results before exposure; text precedes image forwarding',async()=>{
    const previous={key:process.env.KIRA_PUBLIC_MODERATION_API_KEY,base:process.env.KIRA_PUBLIC_MODERATION_BASE_URL};
    process.env.KIRA_PUBLIC_MODERATION_API_KEY='synthetic-moderation-key';process.env.KIRA_PUBLIC_MODERATION_BASE_URL='https://synthetic.example.invalid/v1';
    try{
        const calls:any[]=[];let flagged=false;
        const fetcher=async(url:string,options:any)=>{
            assert.equal(url,'https://synthetic.example.invalid/v1/moderations');assert.equal(options.headers.authorization,'Bearer synthetic-moderation-key');
            calls.push(JSON.parse(options.body));return new Response(JSON.stringify({results:[{flagged,categories:{'sexual/minors':flagged}}]}),{headers:{'content-type':'application/json'}});
        };
        await moderateAccountInputs([{type:'text',text:'Synthetic ordinary question'},{type:'image_url',image_url:{url:'data:image/png;base64,c3ludGhldGlj'}}],fetcher);
        assert.equal(calls.length,2);assert.equal(calls[0].input[0].type,'text');assert.equal(calls[1].input[0].type,'image_url');
        flagged=true;calls.length=0;
        await assert.rejects(()=>moderateAccountInputs([{type:'text',text:'Synthetic flagged fixture'},{type:'image_url',image_url:{url:'data:image/png;base64,c3ludGhldGlj'}}],fetcher),(e:any)=>e.code==='content_policy_violation');
        assert.equal(calls.length,1,'a flagged accompanying request never forwards its image');
        await assert.rejects(()=>moderateAccountResponse(new Response(JSON.stringify({choices:[{message:{content:'Synthetic flagged output'}}]}),{headers:{'content-type':'application/json'}}),fetcher),(e:any)=>e.code==='content_policy_violation');
        await assert.rejects(()=>moderateAccountInputs([{type:'text',text:'Synthetic'}],async()=>new Response('{}')),(e:any)=>e.code==='moderation_unavailable');
        await assert.rejects(()=>moderateAccountInputs([{type:'text',text:'Synthetic'}],async()=>{throw Error('Synthetic outage');}),(e:any)=>e.code==='moderation_unavailable');
        flagged=false;calls.length=0;
        const form=new FormData();form.set('prompt','Synthetic image edit');form.set('image',new Blob([Buffer.from('synthetic')],{type:'image/png'}),'synthetic.png');
        await moderateAccountRequest(form,fetcher);assert.equal(calls.length,2);
        const extracted=moderationInputs({input:[{type:'input_text',text:'Synthetic prompt'},{type:'input_image',image_url:'data:image/png;base64,c3ludGhldGlj'}],output:[{type:'function_call',arguments:'{"text":"Synthetic tool argument"}'}]});
        assert.equal(extracted.filter(x=>x.type==='text').length,2);assert.equal(extracted.filter(x=>x.type==='image_url').length,1);
        const refusal=await moderateAccountInputs([{type:'text',text:'Synthetic'}],async()=>new Response(JSON.stringify({results:[{flagged:true,categories:{}}]}))).catch(e=>e);
        assert.equal(accountPolicyError({cause:refusal})?.code,'content_policy_violation','SDK wrapping does not turn policy denial into a fallback');

        calls.length = 0;
        const stale = Error('Synthetic reference removed after text moderation');
        await assert.rejects(moderateAccountRequest(form, fetcher, undefined, async () => {
            assert.equal(calls.length, 1);
            assert.equal(calls[0].input[0].type, 'text');
            throw stale;
        }), stale);
        assert.equal(calls.length, 1);
    }finally{
        if(previous.key===undefined)delete process.env.KIRA_PUBLIC_MODERATION_API_KEY;else process.env.KIRA_PUBLIC_MODERATION_API_KEY=previous.key;
        if(previous.base===undefined)delete process.env.KIRA_PUBLIC_MODERATION_BASE_URL;else process.env.KIRA_PUBLIC_MODERATION_BASE_URL=previous.base;
    }
});

test('cancellation reaches moderation transport and prevents the image batch', async t => {
    const previousKey = process.env.KIRA_PUBLIC_MODERATION_API_KEY;
    process.env.KIRA_PUBLIC_MODERATION_API_KEY = 'synthetic-moderation-key';
    t.after(() => {
        if (previousKey === undefined) delete process.env.KIRA_PUBLIC_MODERATION_API_KEY;
        else process.env.KIRA_PUBLIC_MODERATION_API_KEY = previousKey;
    });
    const controller = new AbortController();
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const fetch = t.mock.fn(async (_url: string, { signal }: RequestInit) => {
        assert.ok(signal);
        assert.equal(signal.aborted, false);
        start();
        return new Promise<Response>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
    });
    const form = new FormData();
    form.set('prompt', 'Synthetic edit');
    form.set('image', new Blob(['synthetic'], { type: 'image/png' }));
    const pending = moderateAccountRequest(form, fetch, controller.signal);
    await Promise.race([started, pending]);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(fetch.mock.callCount(), 1);
});

test('cancellation at the account gateway stops each subsequent stage and releases the same image reservation', async t => {
    const previousTenant = process.env.KIRA_TENANT_ID;
    const send = Object.getOwnPropertyDescriptor(process, 'send');
    const connected = Object.getOwnPropertyDescriptor(process, 'connected');
    process.env.KIRA_TENANT_ID = 'synthetic-tenant';
    Object.defineProperty(process, 'connected', { value: true, configurable: true });
    t.after(() => {
        if (previousTenant === undefined) delete process.env.KIRA_TENANT_ID;
        else process.env.KIRA_TENANT_ID = previousTenant;
        if (send) Object.defineProperty(process, 'send', send);
        else Reflect.deleteProperty(process, 'send');
        if (connected) Object.defineProperty(process, 'connected', connected);
        else Reflect.deleteProperty(process, 'connected');
    });

    for (const stage of ['before-reserve', 'reserve', 'moderate', 'detached', 'commit', 'fetch', 'success',
        'stale-before-reserve', 'stale-before-commit', 'stale-before-fetch'] as const) {
        await t.test(stage, async t => {
            const controller = new AbortController();
            const target = 'https://synthetic.example.invalid/v1/images/edits';
            const stages: string[] = [];
            const reservationIds: unknown[] = [];
            const staleError = new Error('Synthetic reservation or reference expired');
            let stale = stage === 'stale-before-reserve';
            let startModeration!: () => void;
            let resumeModeration!: () => void;
            const moderationStarted = new Promise<void>(resolve => { startModeration = resolve; });
            const moderationResumed = new Promise<void>(resolve => { resumeModeration = resolve; });
            Object.defineProperty(process, 'send', { configurable: true, value: (message: {
                id: string, operation: string, data: { reserveOnly?: boolean, imageOperationId?: string },
            }) => {
                const phase = message.operation === 'release' ? 'release' : message.data.reserveOnly ? 'reserve' : 'commit';
                assert.equal(message.operation, phase === 'release' ? 'release' : 'outbound');
                stages.push(phase);
                reservationIds.push(message.data.imageOperationId);
                if (stage === phase) controller.abort();
                if (stage === 'stale-before-fetch' && phase === 'commit') stale = true;
                process.emit('message', { type: 'kira-account-result', id: message.id, ok: true }, undefined);
                return true;
            } });
            t.mock.method(moderation, 'moderateAccountRequest', async (_body: unknown, _fetcher: unknown, signal: AbortSignal) => {
                assert.equal(signal, controller.signal);
                stages.push('moderate');
                if (stage === 'moderate') controller.abort();
                if (stage === 'stale-before-commit') stale = true;
                if (stage === 'detached') {
                    startModeration();
                    await moderationResumed;
                }
            });
            t.mock.method(moderation, 'moderateAccountResponse', async (_response: Response, _fetcher: unknown, signal: AbortSignal) => {
                assert.equal(signal, controller.signal);
                stages.push('response');
            });
            const fetch = accountPolicyFetch('openai', async (_url: string, options: RequestInit) => {
                assert.equal(options.signal, controller.signal);
                stages.push('fetch');
                if (stage === 'fetch') controller.abort();
                return new Response();
            }, async () => {
                if (stale) throw staleError;
            });
            if (stage === 'before-reserve') controller.abort();
            const operation = { id: 'synthetic-turn', background: false };
            const request = () => fetch(target, { method: 'POST', signal: controller.signal });
            let pending: Promise<Response>;
            if (stage === 'detached') {
                await withAccountAiOperation(operation, async () => {
                    pending = request();
                    await Promise.race([moderationStarted, pending]);
                });
                controller.abort();
                resumeModeration();
            } else pending = withAccountAiOperation(operation, request);
            if (stage === 'success') await pending!;
            else await assert.rejects(pending!, stage.startsWith('stale-') ? staleError : { name: 'AbortError' });
            const ordered = ['reserve', 'moderate', 'commit', 'fetch', 'response'];
            const last = stage === 'success' ? 'response' : stage === 'detached' || stage === 'stale-before-commit' ? 'moderate'
                : stage === 'stale-before-fetch' ? 'commit' : stage;
            assert.deepEqual(stages, stage === 'before-reserve' || stage === 'stale-before-reserve'
                ? [] : [...ordered.slice(0, ordered.indexOf(last) + 1), 'release']);
            if (reservationIds.length) {
                assert.equal(typeof reservationIds[0], 'string');
                assert.ok(reservationIds.every(id => id === reservationIds[0]));
            }
        });
    }
});
