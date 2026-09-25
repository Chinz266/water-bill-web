import { PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { routes } from '../../../../app.routes';
import { AuthService } from '../../services/auth.service';
import { LoginComponent } from '../login/login';
import { RegisterComponent } from './register';

describe('Guest registration navigation', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      providers: [
        provideRouter(routes), provideHttpClient(), provideHttpClientTesting(),
        { provide: PLATFORM_ID, useValue: 'browser' },
        { provide: AuthService, useValue: {
          isLoggedIn: () => false, isAdmin: () => false, isMember: () => false,
          homeUrl: () => '/home',
        } },
      ],
    }).compileComponents();
  });

  it('opens the registration form from the Login link without signing in', async () => {
    const harness = await RouterTestingHarness.create();
    await harness.navigateByUrl('/login', LoginComponent);
    const link = harness.routeNativeElement?.querySelector('a[href="/register"]') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    link.click();
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/register');
    expect(harness.routeNativeElement?.querySelector('#confirmPassword')).toBeTruthy();
  });

  it('allows opening /register directly as a guest', async () => {
    const harness = await RouterTestingHarness.create();
    const page = await harness.navigateByUrl('/register', RegisterComponent);
    expect(page.form).toBeTruthy();
  });
});
