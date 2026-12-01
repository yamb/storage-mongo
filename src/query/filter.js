import { QueryValidationError } from '#core/errors';
import {
  encodeInstant,
  InstantSchema,
  OptionFilterSchema,
  QuerySchema,
  TagsSchema
} from '#core/schemas';

import { objectId } from '../storage/internal.js';

const fields = new Set([
  'status',
  'tags',
  'any',
  'ids',
  'uri',
  'before',
  'after',
  'options',
  'cursor'
]);

function invalid(field, message) {
  return new QueryValidationError(`query.${field} ${message}`, { details: { field } });
}

function text(field, value) {
  if (typeof value !== 'string' || value === '') {
    throw invalid(field, 'must be a nonempty string');
  }

  return value;
}

function tags(field, value) {
  const result = TagsSchema.safeParse(value);

  if (!result.success) {
    throw invalid(field, 'must be an array of up to 50 strings of 1 to 64 UTF-16 units');
  }

  return result.data;
}

function instant(field, value) {
  const result = InstantSchema.safeParse(value);

  if (!result.success) {
    throw invalid(field, 'must be an instant');
  }

  return encodeInstant(result.data);
}

function option(value, defaulted) {
  if (value === null) {
    return defaulted
      ? { $eq: null, $not: { $type: 'array' } }
      : { $type: 'null', $not: { $type: 'array' } };
  }

  return defaulted
    ? { $in: [value, null], $not: { $type: ['null', 'array'] } }
    : { $eq: value, $not: { $type: 'array' } };
}

export function buildMongoFilter(query, descending = true, defaults = {}) {
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && !fields.has(key)) {
      throw invalid(key, 'is not supported');
    }
  }

  const filter = {};

  if (query.options !== undefined) {
    const result = OptionFilterSchema.safeParse(query.options);

    if (!result.success) {
      throw new QueryValidationError(
        'options filter requires supported names and scalar JSON values'
      );
    }

    const entries = Object.entries(result.data);

    if (entries.length > 0) {
      filter.options = { $not: { $type: 'array' } };
    }

    for (const [key, value] of entries) {
      filter[`options.${key}`] = option(
        value,
        Object.hasOwn(defaults, key) && defaults[key] === value
      );
    }
  }

  if (query.status !== undefined) {
    filter.status = text('status', query.status);
  }

  if (query.tags !== undefined) {
    const all = tags('tags', query.tags);

    if (all.length > 0) {
      filter.tags = { $all: all };
    }
  }

  if (query.any !== undefined) {
    filter.tags = { ...filter.tags, $in: tags('any', query.any) };
  }

  if (query.ids !== undefined) {
    const result = QuerySchema.shape.ids.safeParse(query.ids);

    if (!result.success) {
      throw invalid('ids', 'must be an array of up to 50 post IDs');
    }

    filter._id = { $in: result.data.map(objectId).filter(Boolean) };
  }

  if (query.uri !== undefined) {
    filter.uri = text('uri', query.uri);
  }

  if (query.before !== undefined || query.after !== undefined) {
    filter.publishedAt = {};

    if (query.before !== undefined) {
      filter.publishedAt.$lt = instant('before', query.before);
    }

    if (query.after !== undefined) {
      filter.publishedAt.$gt = instant('after', query.after);
    }
  }

  if (query.cursor !== undefined) {
    const { cursor } = query;

    if (cursor === null || typeof cursor !== 'object') {
      throw invalid('cursor', 'must be an object with publishedAt and uri');
    }

    const operator = descending ? '$lt' : '$gt';
    const date = instant('cursor.publishedAt', cursor.publishedAt);
    const uri = text('cursor.uri', cursor.uri);

    filter.$or = [
      { publishedAt: { [operator]: date } },
      { publishedAt: date, uri: { [operator]: uri } }
    ];
  }

  return filter;
}
