import * as assert from 'assert';
import { escapeHtml, getHistoryHtml } from '../historyView';
import { Revision } from '../revisionStore';

const NONCE = 'test-nonce';

function revision(overrides: Partial<Revision> = {}): Revision {
    return { id: 'rev-1', timestamp: 1700000000000, hash: 'abc', ...overrides };
}

/** The panel's HTML with the script and style blocks removed, leaving only markup. */
function markup(html: string): string {
    return html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
}

suite('History view', () => {
    test('escapes HTML special characters', () => {
        assert.strictEqual(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#039;y&#039;&gt;&amp;&lt;/a&gt;');
    });

    test('shows the file name without its folder, for either path separator', () => {
        assert.ok(getHistoryHtml('/home/user/project/app.ts', [], NONCE).includes('Revisions for app.ts'));
        assert.ok(getHistoryHtml('C:\\Users\\user\\project\\app.ts', [], NONCE).includes('Revisions for app.ts'));
    });

    test('a file name cannot inject markup', () => {
        const html = getHistoryHtml('/tmp/<img src=x onerror=alert(1)>.js', [revision()], NONCE);

        assert.ok(!html.includes('<img'));
        assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;.js'));
    });

    test('a revision name cannot inject markup or break out of an attribute', () => {
        const name = `Bob's "fix" <script>alert(1)</script> ');alert(2);//`;
        const html = getHistoryHtml('/tmp/app.ts', [revision({ name })], NONCE);

        assert.ok(!markup(html).includes('<script'));
        assert.ok(!html.includes(name));
        // Shown as text, and prefilled in the rename box, both fully escaped.
        assert.strictEqual(html.split(escapeHtml(name)).length - 1, 2);
    });

    test('a revision id cannot break out of its attribute', () => {
        const html = getHistoryHtml('/tmp/app.ts', [revision({ id: '"><img src=x>' })], NONCE);

        assert.ok(!html.includes('<img'));
    });

    test('uses no inline event handlers and loads nothing from the network', () => {
        const html = getHistoryHtml('/tmp/app.ts', [revision({ name: 'named' }), revision({ id: 'rev-2' })], NONCE);

        assert.ok(!/\son\w+\s*=/i.test(markup(html)), 'found an inline event handler');
        assert.ok(!/\sstyle\s*=/i.test(markup(html)), 'found an inline style attribute');
        assert.ok(!/https?:\/\//i.test(html), 'found a network URL');
        assert.ok(!/<(script|link|img|iframe)[^>]*\s(src|href)\s*=/i.test(html), 'found an external resource');
    });

    test('restricts scripts and styles to the blocks carrying the nonce', () => {
        const html = getHistoryHtml('/tmp/app.ts', [revision()], NONCE);

        assert.ok(html.includes(`content="default-src 'none'; style-src 'nonce-${NONCE}'; script-src 'nonce-${NONCE}';"`));
        assert.strictEqual((html.match(/<script/g) ?? []).length, 1);
        assert.strictEqual((html.match(/<style/g) ?? []).length, 1);
        assert.ok(html.includes(`<script nonce="${NONCE}">`));
        assert.ok(html.includes(`<style nonce="${NONCE}">`));
    });

    test('lists every revision with its id, number and actions', () => {
        const html = getHistoryHtml('/tmp/app.ts', [revision({ id: 'first' }), revision({ id: 'second', name: 'Checkpoint' })], NONCE);

        assert.ok(html.includes('data-revision-id="first"'));
        assert.ok(html.includes('data-revision-id="second"'));
        assert.ok(html.includes('<span class="name">Revision 1</span>'));
        assert.ok(html.includes('<span class="name">Checkpoint</span>'));
        assert.ok(html.includes('<span class="number">(#2)</span>'));
        for (const action of ['compare', 'restore', 'restoreInplace']) {
            assert.strictEqual(html.split(`data-action="${action}"`).length - 1, 2);
        }
    });

    test('the panel script is valid JavaScript and contains no user data', () => {
        const withData = getHistoryHtml('/tmp/secret-file.ts', [revision({ id: 'secret-id', name: 'secret-name' })], NONCE);
        const empty = getHistoryHtml('', [], NONCE);
        const script = (html: string) => /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)![1];

        assert.doesNotThrow(() => new Function(script(withData)));
        assert.strictEqual(script(withData), script(empty));
    });
});
