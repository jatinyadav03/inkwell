export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Not found') => new HttpError(404, what);
export const forbidden = (what = 'Forbidden') => new HttpError(403, what);
export const badRequest = (what = 'Bad request') => new HttpError(400, what);
export const unauthorized = (what = 'Not signed in') => new HttpError(401, what);
