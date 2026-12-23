import { UPLOAD_NETWORK_ERROR_MESSAGE } from '../constants/messages';
import { sanitizeUploadErrorForDisplay } from './sanitizeUploadError';

describe('sanitizeUploadErrorForDisplay', () => {
  it('maps audio storage 503 copy to a friendly line', () => {
    expect(sanitizeUploadErrorForDisplay('Audio storage is unavailable')).toBe(
      'Audio storage is currently unavailable. Try again later.',
    );
  });

  it('maps Android UnknownHost / fetch-failed copy to a friendly fallback', () => {
    expect(
      sanitizeUploadErrorForDisplay(
        'fetch failed: java.net.UnknownHostException: Unable to resolve host "dev.api.fluent.bible": No address associated with hostname',
      ),
    ).toBe(UPLOAD_NETWORK_ERROR_MESSAGE);
  });

  it('maps 404 / assignment auth-mask text to a friendly fallback', () => {
    expect(
      sanitizeUploadErrorForDisplay(
        'Request failed with status 404: Not Found',
      ),
    ).toBe("Couldn't reach this recording on the server.");
  });

  it('does not treat local File not found as a 404 auth-mask', () => {
    const sanitized = sanitizeUploadErrorForDisplay(
      'File not found: /data/user/0/org.etentechfoundation.fluent/files/recordings/rec_abc.m4a',
    );
    expect(sanitized).toBe('File not found');
  });

  it('strips Android storage paths from the message', () => {
    const raw =
      'Local file missing: /data/user/0/org.etentechfoundation.fluent/files/recordings/rec_abc.m4a';
    const sanitized = sanitizeUploadErrorForDisplay(raw);
    expect(sanitized).not.toMatch(/\/data\/user\//);
    expect(sanitized).not.toMatch(/rec_abc\.m4a/);
    expect(sanitized).toMatch(/Local file missing/i);
  });

  it('strips /storage/ paths', () => {
    const sanitized = sanitizeUploadErrorForDisplay(
      'Failed to read /storage/emulated/0/Android/data/org.etentechfoundation.fluent/files/take.m4a',
    );
    expect(sanitized).not.toMatch(/\/storage\//);
  });

  it('strips file:///data/data and content:// paths from worker-style errors', () => {
    expect(
      sanitizeUploadErrorForDisplay(
        'Recording file missing: file:///data/data/org.etentechfoundation.fluent/files/rec.m4a',
      ),
    ).toBe('Recording file missing');
    expect(
      sanitizeUploadErrorForDisplay(
        'Recording file missing: content://media/external/audio/123',
      ),
    ).toBe('Recording file missing');
  });

  it('uses only the first line of multi-line upload_error text', () => {
    expect(
      sanitizeUploadErrorForDisplay(
        'Audio storage is unavailable\nResponse body: {"secret":true}',
      ),
    ).toBe('Audio storage is currently unavailable. Try again later.');
  });

  it('truncates long strings to 200 characters', () => {
    const raw = `Upload failed: ${'x'.repeat(400)}`;
    const sanitized = sanitizeUploadErrorForDisplay(raw);
    expect(sanitized.length).toBeLessThanOrEqual(200);
    expect(sanitized.endsWith('…')).toBe(true);
  });

  it('returns a generic fallback for empty or whitespace input', () => {
    expect(sanitizeUploadErrorForDisplay('')).toBe('Upload failed');
    expect(sanitizeUploadErrorForDisplay('   ')).toBe('Upload failed');
  });
});
