# Trip Desk Plus — test aur update report

14 December 2026 · Windows x64 desktop aur Render backend

## Natija

Disposable PostgreSQL par 18 migrations aur local API ke saath 52 tests pass hue. Fresh owner registration ka test alag khali database par pass hua. Server suite mein 251 tests pass hue. Kul 304 alag tests pass hue. Real pg_dump aur restore ka ek test skip hua kyun ke pg_dump aur pg_restore available nahi thay. Ye software checks hain. Aapke live accounts, balances, tax returns ya books ki independent financial audit nahi hui.

## Package aur hisaab

Har row ke liye do alag bookings banayi gayin. Pehli complete ki aur doosri confirm hone ke baad cancel ki. Dono mein do seats thin. Neeche tamam figures test amounts hain.

| Package | Services | Sale | Receipts | Completion par baqi | Cancellation par refund | Cash mein fee | Khali seats after cancellation |
|---|---|---:|---:|---:|---:|---:|---:|
| Tour | Flight, hotel, transfer, meals | 100,000 | 35,000 + 65,000 | 0 | 95,000 | 5,000 | 2 |
| Umrah | Flight, Makkah aur Madinah hotels, visa, ziyarat | 100,000 | 35,000 + 65,000 | 0 | 95,000 | 5,000 | 2 |
| Hajj | Flight, hotel, visa, transport | 100,000 | 35,000 + 65,000 | 0 | 95,000 | 5,000 | 2 |

- Har flow mein booking, invoice, cash balance, group seats, trial balance aur reconciliation check huay. Booking banate waqt component skip list khali thi. Completed booking ki cancellation reject hui.
- Status edit se cancellation aur fee approval bypass band kiya. Cancellation ke liye Cancel booking use karein. Reserved seats se kam capacity, overbooking, zero passengers aur ulte package dates reject huay.
- Alag tests mein supplier bill aur payment, recovery, refund reversal, customer advance, credits, expenses, bank transfer, journal reversal, locked periods aur staff approvals check huay.
- Opening paid balance purani receipt ke liye hai aur khud cash ya bank mein entry nahi karta. Nayi payment Customer Payments mein record karein. Har live account ka opening balance aur purane records verify karna alag kaam hai.

## Gemini aur chat

- Gemini ka test aur model list ab form mein enter ki hui key use karte hain. Khali key field par saved key use hoti hai. Purana test sirf saved settings check karta tha. Email writing aur scanners ke independent switches ab saaf dikhte hain.
- Test key encrypt aur decrypt ki. Google ke simulated responses ke saath rejected key, model list, email draft, sample passport fields verify kiye. Asli Google response, quota aur passport recognition accuracy verify nahi hui.
- Chromium mein simulated microphone se recording, discard, review, send aur playback check huay. Local server par do alag logins se uploaded aur downloaded audio bytes match huay. Navbar preview, selected conversation aur unread count check huay. Voice notes 2 minute tak hain. Chat ke bahar voice upload band hai.
- Local SMTP acceptance aur connection drop bhi test hua. Live inbox delivery verify nahi hui.

## Update ka tareeqa

1. Pehle existing database aur uploads ka backup lein. Render par current database URL, JWT_SECRET, email encryption settings aur storage barqarar rakhein. Is update ke liye nayi migration nahi hai.
2. Backend ZIP ke contents existing service ke repository root mein rakhein. Agar Render Root Directory server hai to files us folder mein rakhein. Node 24, npm ci aur npm start use karein. Voice notes ke liye persistent uploads folder ya configured S3 storage chahiye warna redeploy par files kho sakti hain.
3. Purana app band karein. Win64 ZIP poori extract karein. Travel Agency Manager.exe usi folder se chalayein. Ye unsigned build hai. Linux par package aur archive verify hue. Windows launch aur actual microphone permissions verify nahi huin.
4. Email Settings → Gemini AI mein key aur model check karein. Load available models se image aur PDF support wala model select karein. Test Gemini Connection sirf text generation check karta hai. Enable both aur Save Settings dabayein. Kisi authorized test document se scanner alag verify karein. Key chat mein kabhi share na karein.
5. Navbar mein message icon se preview aur staff name se chat kholein. Mic → Stop → review → Send use karein. Discard ke liye X dabayein.
