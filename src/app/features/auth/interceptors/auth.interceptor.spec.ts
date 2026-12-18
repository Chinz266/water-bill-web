import { TestBed } from '@angular/core/testing';
import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { API_BASE_URL } from '../../../core/api.config';
import { AuthService } from '../services/auth.service';
import { authInterceptor } from './auth.interceptor';

describe('authInterceptor', () => {
  let http: HttpClient;
  let httpMock: HttpTestingController;
  let router: Router;
  let authStub: {
    getToken: ReturnType<typeof vi.fn>;
    isMember: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    authStub = {
      getToken: vi.fn(() => 'jwt-token'),
      isMember: vi.fn(() => false),
      logout: vi.fn(),
    };

    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: authStub },
      ],
    });

    http = TestBed.inject(HttpClient);
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('ไม่ล้างเซสชันหรือเด้งหน้าเมื่อ /auth/login คืน 401 (รหัสผ่านผิด)', () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    let status = 0;

    http.post(`${API_BASE_URL}/auth/login`, { email: 'a@b.c', password: 'wrong' }).subscribe({
      error: (err) => { status = err.status; },
    });

    httpMock.expectOne(`${API_BASE_URL}/auth/login`).flush({}, { status: 401, statusText: 'Unauthorized' });

    expect(status).toBe(401);
    expect(authStub.logout).not.toHaveBeenCalled();
    expect(navSpy).not.toHaveBeenCalled();
  });

  it('ล้างเซสชันและเด้งไป /login เมื่อ API ฝั่งเจ้าหน้าที่คืน 401', () => {
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    http.get(`${API_BASE_URL}/bills`).subscribe({ error: () => {} });

    httpMock.expectOne(`${API_BASE_URL}/bills`).flush({}, { status: 401, statusText: 'Unauthorized' });

    expect(authStub.logout).toHaveBeenCalledTimes(1);
    expect(navSpy).toHaveBeenCalledWith(['/login'], { queryParams: { redirectTo: '/' } });
  });

  it('เด้งไป /member/login เมื่อ API ฝั่งลูกบ้านคืน 401', () => {
    authStub.isMember.mockReturnValue(true);
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    http.get(`${API_BASE_URL}/me/bills`).subscribe({ error: () => {} });

    httpMock.expectOne(`${API_BASE_URL}/me/bills`).flush({}, { status: 401, statusText: 'Unauthorized' });

    expect(authStub.logout).toHaveBeenCalledTimes(1);
    expect(navSpy).toHaveBeenCalledWith(['/member/login'], { queryParams: { redirectTo: '/' } });
  });
});
