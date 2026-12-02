import { Link } from "react-router-dom";
import { MapPin, Phone, Mail, ArrowUpRight } from "lucide-react";
import amayaLogo from "../assets/images/amayalogo.png";
import { formatBusinessTime, useBusiness } from "../context/BusinessContext.jsx";

function Footer() {
  const currentYear = new Date().getFullYear();
  const { businessSettings } = useBusiness();
  const { businessName, email, phone, address, openingTime, closingTime } = businessSettings;
  const formattedHours = `${formatBusinessTime(openingTime)} – ${formatBusinessTime(closingTime)}`;

  return (
    <footer className="amaya-footer">
      <div className="amaya-footer-main">
        <div className="amaya-footer-brand">
          <Link to="/" className="amaya-brand amaya-footer-logo">
            <img src={amayaLogo} alt="" />
            <span><strong>Amaya&apos;s</strong><small>DRINKS &amp; BITES</small></span>
          </Link>
          <p>Good food, refreshing drinks, and meaningful moments. We&apos;re glad you&apos;re here.</p>
          <Link to="/menu" className="amaya-footer-cta">Explore the menu <ArrowUpRight size={15} /></Link>
        </div>

        <div className="amaya-footer-column">
          <h2>Explore</h2>
          <nav aria-label="Footer navigation">
            <Link to="/">Home</Link><Link to="/menu">Menu</Link><Link to="/about">About</Link><Link to="/contact">Contact</Link>
          </nav>
        </div>

        <div className="amaya-footer-column">
          <h2>Visit Amaya</h2>
          {address && <p className="amaya-footer-detail"><MapPin size={15} />{address}</p>}
          {phone && <a className="amaya-footer-detail" href={`tel:${phone}`}><Phone size={15} />{phone}</a>}
          {email && <a className="amaya-footer-detail" href={`mailto:${email}`}><Mail size={15} />{email}</a>}
          {!address && !phone && !email && <Link to="/contact">Contact details</Link>}
        </div>

        <div className="amaya-footer-column">
          <h2>Opening Hours</h2>
          <p>Monday – Sunday</p>
          <strong>{formattedHours}</strong>
        </div>
      </div>
      <div className="amaya-footer-bottom"><span>© {currentYear} {businessName}. All rights reserved.</span><span>Made for good moments.</span></div>
    </footer>
  );
}

export default Footer;
