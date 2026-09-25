import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { SecurePhotoDirective } from './secure-photo.directive';
import { API_BASE_URL } from './api.config';
import { authInterceptor } from '../features/auth/interceptors/auth.interceptor';
import { AuthService } from '../features/auth/services/auth.service';

@Component({ imports: [SecurePhotoDirective], template: '<img [securePhoto]="url" (error)="failed = true" />' })
class Host { url = `${API_BASE_URL}/uploads/meters/1.jpg`; failed = false; }

describe('Private meter photos', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [Host], providers: [provideRouter([]), provideHttpClient(withInterceptors([authInterceptor])), provideHttpClientTesting(),
        { provide: AuthService, useValue: { getToken: () => 'village-token' } }],
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:private-photo');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });
  afterEach(() => { TestBed.inject(HttpTestingController).verify(); vi.restoreAllMocks(); });

  it('loads with bearer authentication and revokes the blob when leaving the page', () => {
    const fixture = TestBed.createComponent(Host); fixture.detectChanges();
    const request = TestBed.inject(HttpTestingController).expectOne(fixture.componentInstance.url);
    expect(request.request.headers.get('Authorization')).toBe('Bearer village-token');
    request.flush(new Blob(['photo'], { type: 'image/jpeg' }));
    expect(fixture.nativeElement.querySelector('img').src).toBe('blob:private-photo');
    fixture.destroy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:private-photo');
  });
  it('shows the existing missing-image state when access is denied', () => {
    const fixture = TestBed.createComponent(Host); fixture.detectChanges();
    TestBed.inject(HttpTestingController).expectOne(fixture.componentInstance.url).flush(null, { status: 404, statusText: 'Not Found' });
    expect(fixture.componentInstance.failed).toBe(true);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
