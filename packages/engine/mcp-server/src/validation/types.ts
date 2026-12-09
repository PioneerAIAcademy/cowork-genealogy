/** One error found in a project document: where, and what is wrong. */

export interface ValidationError {
  path: string;
  message: string;
}

