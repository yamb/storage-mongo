import assert from 'node:assert/strict';

import { MongoClient } from 'mongodb';
import { yamb } from 'yamb';

import { mongodb, test, uri } from './prepared-mongodb.js';

const instant = '2026-04-26T12:00:00.000000001Z';
const fields = ['id', 'uri', 'slug', 'title', 'status', 'createdAt', 'updatedAt', 'publishedAt'];

const raw = (slug, extra) => ({
  uri: `drafts/${slug}`,
  slug,
  title: slug,
  text: `body of ${slug}`,
  status: 'draft',
  tags: [],
  links: { related: [] },
  options: {},
  createdAt: instant,
  updatedAt: instant,
  ...extra
});

const published = (slug, tags, publishedAt = instant) =>
  raw(slug, { uri: `2026/04/${slug}`, status: 'published', tags, publishedAt });

async function seed(client) {
  const storage = mongodb(client ? { client } : {});
  const blog = yamb({
    storage,
    clock: () => Temporal.Instant.from('2026-06-01T00:00:00Z')
  });
  const ids = {};

  await blog.open();

  for (const [name, record] of Object.entries({
    A: published('alpha', ['svg', 'vector']),
    B: published('bravo', ['svg']),
    C: published('charlie', ['vector'], '2026-04-02T00:00:00.000000000Z'),
    D: raw('delta', { tags: ['svg'] }),
    E: published('echo', ['$svg', 'a"b'], '2026-04-01T00:00:00.000000000Z'),
    missing: raw('missing')
  })) {
    const saved = await storage.save(record);
    ids[name] = saved.id;
  }

  await storage.remove(ids.missing);
  await blog.sync();

  const names = async (source) => {
    const found = await Array.fromAsync(source, ({ id }) => id);
    return found.map((id) => Object.keys(ids).find((name) => ids[name] === id)).join('');
  };

  return { blog, storage, ids, names };
}

test('any, tags and ids select the same posts in traversal, count and selected rows', async () => {
  const { blog, ids, names } = await seed();
  const { A, C, D, missing } = ids;

  for (const [query, expected] of [
    [{ any: ['svg', 'vector', 'svg'] }, 'BAC'],
    [{ tags: ['svg', 'vector'] }, 'A'],
    [{ tags: ['svg'], any: ['vector'] }, 'A'],
    [{ any: ['$svg'] }, 'E'],
    [{ any: ['a"b'] }, 'E'],
    [{ any: ['SVG', '.*'] }, ''],
    [{ any: [] }, ''],
    [{}, 'BACE'],
    [{ ids: [C, missing, D, A, C] }, 'AC'],
    [{ ids: [missing, 'not-a-stored-id', '\ud800', A.toUpperCase()] }, ''],
    [{ ids: [] }, ''],
    [{ ids: [A, C], any: ['svg'] }, 'A'],
    [{ ids: [A, C], tags: ['vector'], any: ['vector'] }, 'AC']
  ]) {
    const posts = blog.all({ status: 'published', ...query });

    assert.equal(await names(posts), expected);
    assert.equal(await names(posts.select('id')), expected);
    assert.equal(await posts.count(), expected.length);
  }

  const family = blog.all({ status: 'published', any: ['svg', 'vector'] });
  const [post] = await Array.fromAsync(family.offset(1).limit(1));
  assert.equal(post.id, A);
  assert.equal(post.text, 'body of alpha');
});

test('selected rows agree with full posts in every order', async () => {
  const { blog } = await seed();

  for (const order of ['publishedAt', '-publishedAt', 'createdAt', '-updatedAt', 'title']) {
    const posts = await Array.fromAsync(blog.all().order(order));
    const selected = await Array.fromAsync(
      blog
        .all()
        .order(order)
        .select(...fields)
    );

    assert.deepEqual(
      selected.map((row) => Object.entries(row).map(([field, value]) => `${field}=${value}`)),
      posts.map((post) =>
        fields
          .filter((field) => post[field] !== undefined)
          .map((field) => `${field}=${post[field]}`)
      )
    );
  }

  const [row] = await Array.fromAsync(blog.published.select('uri', 'updatedAt'));
  assert.equal(row.updatedAt.toString(), instant);
});

test('one find transfers only the selected fields', async () => {
  await using client = new MongoClient(uri, { retryWrites: false, monitorCommands: true });
  const { blog, storage, ids } = await seed(client);
  const commands = [];
  const documents = [];

  client.on('commandStarted', ({ command }) => commands.push(command));
  client.on('commandSucceeded', ({ reply }) => documents.push(...(reply.cursor?.firstBatch ?? [])));

  await Array.fromAsync(blog.published.select('uri', 'updatedAt'));
  assert.deepEqual(
    documents.map((document) => Object.keys(document).join()),
    Array(4).fill('uri,updatedAt')
  );
  documents.length = 0;

  const links = blog.all({ status: 'published', ids: Object.values(ids) });
  await Array.fromAsync(links.select('id', 'title'));
  assert.deepEqual(
    documents.map((document) => Object.keys(document).join()),
    Array(4).fill('_id,title')
  );

  const [first, second, ...rest] = commands;
  assert.equal(first.find, 'posts');
  assert.equal(second.find, 'posts');
  assert.deepEqual(rest, []);

  commands.length = 0;
  const family = blog.all({ status: 'published', any: ['svg', 'vector'] });
  await family.count();
  await Array.fromAsync(family.limit(10));
  assert.deepEqual(
    commands.map((command) => Object.keys(command)[0]),
    ['aggregate', 'find']
  );

  await blog.close();
  await storage.close();
});

test('selected rows follow writes, and exit and abort keep their reason', async () => {
  const { blog, storage, ids } = await seed();
  const selected = blog.all({ ids: [ids.A] }).select('uri', 'status');
  const post = await blog.find(ids.A);

  post.slug = 'renamed';
  await post.archive();

  assert.deepEqual(await Array.fromAsync(selected), [
    { uri: '2026/04/renamed', status: 'archived' }
  ]);

  for await (const row of storage.select({}, ['uri'])) {
    assert.deepEqual(Object.keys(row), ['uri']);
    break;
  }

  const controller = new AbortController();
  const reason = { cancelled: true };

  await assert.rejects(
    async () => {
      for await (const _ of storage.select({}, ['id'], { signal: controller.signal })) {
        controller.abort(reason);
      }
    },
    (error) => error === reason
  );
});

test('storage rejects unknown fields and malformed predicates', async () => {
  const { storage } = await seed();

  for (const names of [undefined, [], ['text'], ['id', '_id'], ['$where'], 'id']) {
    assert.throws(() => storage.select({}, names), { code: 'YAMB_QUERY_VALIDATION' });
  }

  for (const query of [
    { any: { $ne: null } },
    { any: [/svg/] },
    { ids: [{ $ne: null }] },
    { ids: Array(51).fill('a') }
  ]) {
    assert.throws(() => storage.all(query), { code: 'YAMB_QUERY_VALIDATION' });
    await assert.rejects(storage.count(query), { code: 'YAMB_QUERY_VALIDATION' });
  }
});
