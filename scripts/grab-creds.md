# Grab Resy Credentials

1. Open https://resy.com and log in
2. Open DevTools (Cmd+Option+I) → Network tab
3. Click any page or restaurant
4. In the Network tab, filter by "api.resy.com"
5. Click any request → Headers tab
6. Copy these two values:

   Authorization: ResyAPI api_key="XXXX"   →  XXXX is your API key
   X-Resy-Auth-Token: YYYY                 →  YYYY is your auth token

7. Run:  node --env-file=.env dist/cli.js auth set YYYY

Or paste both values here and I'll set them up for you.
