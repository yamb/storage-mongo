import { QueryValidationError } from '#core/errors';
import { FieldsSchema } from '#core/schemas';

import { read } from './all.js';

function convert({ _id, ...row }) {
  return _id === undefined ? row : { ...row, id: String(_id) };
}

export default {
  name: 'select',

  fn(storage, query, fields, options = {}) {
    const result = FieldsSchema.safeParse(fields);

    if (!result.success) {
      throw new QueryValidationError('fields must be a nonempty array of known field names', {
        details: { field: 'fields', issues: result.error.issues }
      });
    }

    const projection = { _id: 0 };

    for (const field of result.data) {
      projection[field === 'id' ? '_id' : field] = 1;
    }

    return read(storage, 'select', query, options, convert, { projection });
  }
};
